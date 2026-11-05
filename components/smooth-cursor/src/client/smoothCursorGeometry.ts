/**
 * Caret geometry, merged from the smooth-cursor-global plugin (MIT): the
 * contenteditable caret rect (with Chromium's empty-box and BR fallbacks) and the
 * mirror-element measurement used for inputs and textareas.
 */

import { CONTENTEDITABLE_SELECTORS, type CursorField } from './smoothCursorFields.ts'
import { fontGlyphMetrics, glyphSampleFor, usableRect } from './smoothCursorMetrics.ts'

export interface CaretPosition {
  x: number
  y: number
  height: number
  width: number
}

interface LineRect {
  left: number
  top: number
  height: number
}

interface CursorMirror {
  host: HTMLDivElement
  mirror: HTMLDivElement
  text: Text
  marker: HTMLSpanElement
  style: string
}

const mirrors = new WeakMap<Document, CursorMirror>()

function mirrorFor(document: Document): CursorMirror {
  const existing = mirrors.get(document)
  if (existing?.host.isConnected) return existing
  const host = document.createElement('div')
  host.className = 'dsh-cursor-measurement'
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = 'position:fixed;left:-10000px;top:0;width:0;height:0;contain:strict;visibility:hidden;pointer-events:none;overflow:hidden'
  const mirror = document.createElement('div')
  const text = document.createTextNode('')
  const marker = document.createElement('span')
  marker.textContent = '\u200B'
  mirror.append(text, marker)
  host.attachShadow({ mode: 'closed' }).appendChild(mirror)
  document.body.appendChild(host)
  const entry = { host, mirror, text, marker, style: '' }
  mirrors.set(document, entry)
  return entry
}

export function disposeCursorGeometry(document: Document): void {
  mirrors.get(document)?.host.remove()
  mirrors.delete(document)
}

function contentEditableCaretRect(
  editor: HTMLElement, range: Range, direction: string, lineHeight: number,
): LineRect | null {
  const nativeRects = range.getClientRects()
  const nativeRect = nativeRects.length > 0
    ? nativeRects[nativeRects.length - 1]
    : range.getBoundingClientRect()
  if (nativeRect !== undefined && usableRect(nativeRect)) {
    return { left: nativeRect.left, top: nativeRect.top, height: nativeRect.height || lineHeight }
  }

  // Chromium returns an empty 0x0 rectangle when a Lexical selection sits inside
  // an empty paragraph or beside a BR. Measure the nearest real node instead of
  // inserting a marker into Lexical's managed DOM.
  const container = range.startContainer
  const offset = range.startOffset
  const probe = range.cloneRange()
  const edgeOfProbe = (edge: 'before' | 'after', pickLast: boolean): LineRect | null => {
    const rects = probe.getClientRects()
    if (rects.length === 0) return null
    const rect = rects[pickLast ? rects.length - 1 : 0]
    if (rect === undefined || !usableRect(rect)) return null
    const fromRight = edge === 'after' ? direction !== 'rtl' : direction === 'rtl'
    return {
      left: fromRight ? rect.right : rect.left,
      top: rect.top,
      height: rect.height || lineHeight,
    }
  }

  if (container.nodeType === 3) {
    const length = container.nodeValue?.length ?? 0
    if (offset < length) {
      probe.setStart(container, offset)
      probe.setEnd(container, offset + 1)
      const nextRect = edgeOfProbe('before', false)
      if (nextRect !== null) return nextRect
    }
    if (offset > 0) {
      probe.setStart(container, offset - 1)
      probe.setEnd(container, offset)
      const previousRect = edgeOfProbe('after', true)
      if (previousRect !== null) return previousRect
    }
  } else if (container.nodeType === 1) {
    const next = container.childNodes[offset]
    if (next !== undefined) {
      probe.selectNode(next)
      const nextRect = edgeOfProbe('before', false)
      if (nextRect !== null) return nextRect
    }
    const previous = offset > 0 ? container.childNodes[offset - 1] : null
    if (previous !== null && previous !== undefined) {
      probe.selectNode(previous)
      const previousRect = edgeOfProbe('after', true)
      if (previousRect !== null) return previousRect
    }
  }

  // A genuinely empty Lexical paragraph has no measurable child, but its block box
  // still identifies the visual line.
  let line: HTMLElement | null = container.nodeType === 1
    ? container as HTMLElement
    : container.parentElement
  while (line !== null && line !== editor) {
    const lineStyle = getComputedStyle(line)
    if (['block', 'list-item', 'flex', 'grid'].includes(lineStyle.display)) {
      const lineRect = line.getBoundingClientRect()
      if (lineRect.width > 0 && lineRect.height > 0) {
        const leftInset = Number.parseFloat(lineStyle.paddingLeft) || 0
        const rightInset = Number.parseFloat(lineStyle.paddingRight) || 0
        const align = lineStyle.textAlign
        let left = direction === 'rtl' ? lineRect.right - rightInset : lineRect.left + leftInset
        if (align === 'center') left = lineRect.left + lineRect.width / 2
        if (align === 'right' || (align === 'end' && direction !== 'rtl')) left = lineRect.right - rightInset
        if (align === 'left' || (align === 'end' && direction === 'rtl')) left = lineRect.left + leftInset
        return { left, top: lineRect.top, height: lineHeight }
      }
    }
    line = line.parentElement
  }
  return null
}

/**
 * Mirror-element measurement: replicate the field's font, place a marker at the
 * caret offset, and read its screen coordinates.
 */
export function measurePosition(el: CursorField, measuredRect?: DOMRectReadOnly): CaretPosition | null {
  // The active caret frame already measures its field for compositor carry.
  // Reuse that read rather than forcing another layout after overlay writes.
  const rect = measuredRect ?? el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return null
  const computed = getComputedStyle(el)
  const fontSize = Number.parseFloat(computed.fontSize) || 14
  const lineHeight = Number.parseFloat(computed.lineHeight) || fontSize * 1.2
  const paddingTop = Number.parseFloat(computed.paddingTop) || 0
  const paddingLeft = Number.parseFloat(computed.paddingLeft) || 0
  const paddingRight = Number.parseFloat(computed.paddingRight) || 0
  const isContentEditable = typeof HTMLElement !== 'undefined' && el instanceof HTMLElement
    && CONTENTEDITABLE_SELECTORS.some(selector => el.matches(selector))

  if (isContentEditable) {
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || !selection.focusNode
      || !el.contains(selection.focusNode)) return null
    const range = selection.isCollapsed
      ? selection.getRangeAt(0) : selection.getRangeAt(0).cloneRange()
    if (!selection.isCollapsed) {
      // Measure the active end without collapsing or otherwise changing Selection.
      range.setStart(selection.focusNode, selection.focusOffset)
      range.collapse(true)
    }
    const rangeRect = contentEditableCaretRect(el, range, computed.direction, lineHeight)
    const hasRangeRect = rangeRect !== null && usableRect(rangeRect)
    const cursorHeight = Math.max(2, fontSize * 1.05)
    const cursorWidth = Math.min(2, Math.max(1, fontSize * 0.08))
    const inlineBoxHeight = hasRangeRect && rangeRect !== null
      ? (rangeRect.height || lineHeight) : lineHeight
    const lineTop = hasRangeRect && rangeRect !== null ? rangeRect.top : rect.top + paddingTop
    const x = hasRangeRect && rangeRect !== null ? rangeRect.left : rect.left + paddingLeft
    const cursorTop = lineTop + Math.max(0, (inlineBoxHeight - cursorHeight) / 2) + 1
    // CodeMirror stretches .cm-content to the full document height and width —
    // the .cm-scroller ancestor is the real viewport — so the content's own rect
    // never clips a caret that scrolled out of view. Intersect with the scroller
    // when the field lives inside one (a no-op for the composer).
    let clipLeft = rect.left
    let clipTop = rect.top
    let clipRight = rect.right
    let clipBottom = rect.bottom
    if (typeof el.closest === 'function') {
      const scroller = el.closest('.cm-scroller')
      if (scroller !== null) {
        const scrollerRect = scroller.getBoundingClientRect()
        clipLeft = Math.max(clipLeft, scrollerRect.left)
        clipTop = Math.max(clipTop, scrollerRect.top)
        clipRight = Math.min(clipRight, scrollerRect.right)
        clipBottom = Math.min(clipBottom, scrollerRect.bottom)
      }
    }
    if (x < clipLeft - 1 || x > clipRight + 1 || cursorTop < clipTop - 1 || cursorTop > clipBottom - 1) {
      return null
    }
    return {
      x: Math.round(x * 10) / 10,
      y: Math.round(cursorTop * 10) / 10,
      height: cursorHeight,
      width: cursorWidth,
    }
  }

  if (!(el instanceof HTMLTextAreaElement) && !(el instanceof HTMLInputElement)) return null
  const contentWidth = el.clientWidth - paddingLeft - paddingRight
  const selection = (el.selectionDirection === 'backward'
    ? el.selectionStart : el.selectionEnd) ?? el.value.length
  const isTextarea = el instanceof HTMLTextAreaElement
  const isPassword = el instanceof HTMLInputElement && el.type === 'password'
  // getBoundingClientRect is the border box: content starts after border + padding.
  const borderTop = Number.parseFloat(computed.borderTopWidth) || 0
  const borderLeft = Number.parseFloat(computed.borderLeftWidth) || 0

  // The mirror holds value.substring(0, selection) plus a zero-width marker, so
  // the selection has to be read first and then decide whether to carry
  // text-align: centering an empty value would park the marker mid-field.
  const previewText = el.value.substring(0, selection)
  const useTextAlign = previewText.length > 0 ? (computed.textAlign || 'start') : 'start'

  const measurement = mirrorFor(el.ownerDocument)
  const { mirror, text, marker } = measurement
  const searchWidth = el instanceof HTMLInputElement && el.type === 'search'
    ? `;width:${Math.max(0, contentWidth - 14)}px` : ''
  const mirrorStyle = 'position:absolute;visibility:hidden;left:0;top:0;'
    + (isTextarea
      ? `white-space:pre-wrap;word-wrap:break-word;overflow:hidden;width:${contentWidth}px`
      : `white-space:pre${searchWidth}`)
    + `;font:${computed.font}`
    + `;line-height:${lineHeight}px;letter-spacing:${computed.letterSpacing}`
    + `;text-transform:${computed.textTransform};text-indent:${computed.textIndent}`
    + `;direction:${computed.direction};tab-size:${computed.tabSize}`
    + `;text-align:${useTextAlign}`
    + `;font-feature-settings:${computed.fontFeatureSettings || 'normal'}`
    + `;font-variant:${computed.fontVariant || 'normal'}`
    + `;word-spacing:${computed.wordSpacing || 'normal'}`
    + `;font-kerning:${computed.fontKerning || 'auto'}`
    + ';padding:0;border:0;margin:0'
    + `;-webkit-text-security:${isPassword ? computed.getPropertyValue('-webkit-text-security') || 'disc' : 'none'}`
  if (measurement.style !== mirrorStyle) {
    mirror.style.cssText = mirrorStyle
    measurement.style = mirrorStyle
  }

  text.data = previewText

  const markerRect = marker.getBoundingClientRect()
  const mirrorRect = mirror.getBoundingClientRect()
  const glyph = fontGlyphMetrics(computed.font, fontSize, glyphSampleFor(el))
  const inlineBoxHeight = markerRect.height || fontSize
  // Canvas metrics are already CSS pixels; scaling them to markerRect's line-height
  // box inflated a 10px numeric glyph to 12.8px.
  const cursorHeight = Math.max(2, glyph.actualAscent + glyph.actualDescent)
  // Rasterised glyph edges land one physical pixel below the mathematical box in
  // Chromium; apply the same optical offset to the synthetic caret.
  const glyphOffsetTop = Math.max(0, (inlineBoxHeight - cursorHeight) / 2) + 1
  const cursorWidth = Math.min(2, Math.max(1, fontSize * 0.08))
  let cursorTop: number
  if (isTextarea) {
    // markerRect already includes the line-height leading; adding another
    // half-leading here was the source of cross-component misalignment.
    cursorTop = rect.top + borderTop + paddingTop
      + (markerRect.top - mirrorRect.top) - el.scrollTop + glyphOffsetTop
  } else {
    // A single-line input centers its line box inside the content box.
    const paddingBottom = Number.parseFloat(computed.paddingBottom) || 0
    const contentHeight = el.clientHeight - paddingTop - paddingBottom
    const lineBoxTop = rect.top + borderTop + paddingTop + (contentHeight - lineHeight) / 2
    cursorTop = lineBoxTop + (markerRect.top - mirrorRect.top) + glyphOffsetTop
  }
  const x = rect.left + borderLeft + paddingLeft + markerRect.left - mirrorRect.left - el.scrollLeft
  text.data = ''

  // Scrolled-out rows and off-viewport positions hide the caret.
  if (x < rect.left - 1 || x > rect.right + 1 || cursorTop < rect.top - 1 || cursorTop > rect.bottom - 1) {
    return null
  }
  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(cursorTop * 10) / 10,
    height: cursorHeight,
    width: cursorWidth,
  }
}
