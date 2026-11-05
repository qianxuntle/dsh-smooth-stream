import { INPUT_SELECTOR, fieldOf, isSupportedField, type CursorField } from './smoothCursorFields.ts'
import { disposeCursorGeometry, measurePosition } from './smoothCursorGeometry.ts'

/*---------------------------------------------------------------------------------------------
 * Cursor transition and smooth-blink CSS adapted from Microsoft VS Code.
 * Copyright (c) Microsoft Corporation. All rights reserved.
 * Licensed under the MIT License. See LICENSE.vscode.txt for the full notice.
 * Upstream: 552fd8b5632f28c0fe244251c61ab603b76ca644
 *--------------------------------------------------------------------------------------------*/

/*
 * The caret is a fixed overlay drawn at the measured text position.
 * Movement follows VS Code's viewCursors.css approach: a native 80ms CSS
 * transition (default `ease`), rather than a fixed fraction per JS frame.
 * The browser retargets an interrupted transition from its actual painted
 * position; typing never builds up a queue of stale destinations, and the
 * duration does not depend on display refresh rate.
 *
 * Reference: microsoft/vscode, src/vs/editor/browser/viewParts/viewCursors/
 * viewCursors.css (MIT, Copyright (c) Microsoft Corporation).
 * Reuse upstream's 80ms easing and pause/resume convention (`none`
 * versus clearing the inline override), including ordinary cross-line moves.
 * Only overlay lifecycle, container scrolling/layout and native IME need DSH
 * adaptation; there is no additional typing-speed or line-distance policy.
 */

const STYLE_ID = 'dsh-input-smooth'
const CURSOR_CLASS = 'dsh-gcursor'
const NATIVE_FALLBACK_ATTRIBUTE = 'data-dsh-smooth-native-caret'
let anchorSequence = 0
const RUNTIME_KEY = '__dshSmoothInputCursorRuntime__'
const FOLLOW_QUIET_MS = 500

/** VS Code's short, finite smooth-caret transition; browser owns interpolation. */
const CARET_TRANSITION_MS = 80

/** Keep cursor movement separate from upstream's smooth blinking. */
const CURSOR_OPACITY = 1
const BLINK_DELAY_MS = 500

interface SmoothCursorRuntime {
  dispose: () => void
}

type RuntimeWindow = Window & {
  [RUNTIME_KEY]?: SmoothCursorRuntime
}

interface CaretGeometry {
  x: number
  y: number
  width: number
  height: number
}

const CSS = [
  // 1) Hide the native caret on every supported control.
  `${INPUT_SELECTOR}{caret-color:transparent!important}`,
  // 2) IME keeps the native editor/selection for candidate placement, but can
  //    use the same smooth overlay. Restore native paint only if measurement
  //    fails; caret-color alone never moves the actual composition selection.
  `${INPUT_SELECTOR.split(',').map(selector => `${selector}[${NATIVE_FALLBACK_ATTRIBUTE}]`).join(',')}{caret-color:auto!important}`,
  '[data-composer-card] textarea::placeholder,[data-question-key] input[type=text]::placeholder{transition:opacity .2s ease}',
  '[data-composer-card] textarea:focus::placeholder,[data-question-key] input[type=text]:focus::placeholder{opacity:.4}',
  // 3) Upstream smooth movement and blinking, with plugin-scoped names. Native
  //    visibility/IME handoff must hide immediately, not fade a second caret.
  `.${CURSOR_CLASS}{position:fixed;left:0;top:0;pointer-events:none;z-index:2147483647;width:2px;height:1.2em;background:var(--dsw-alias-brand-primary,#4f6ef7);border-radius:1px;opacity:${CURSOR_OPACITY};will-change:translate;transition:translate ${CARET_TRANSITION_MS}ms}`,
  `.${CURSOR_CLASS}.dsh-hidden{opacity:0!important;transition:none!important}`,
  `.${CURSOR_CLASS}.dsh-moving{animation:none;opacity:${CURSOR_OPACITY}}`,
  `.${CURSOR_CLASS}.dsh-smooth-blink{animation:dsh-cursor-smooth .5s ease-in-out 0s 20 alternate}`,
  '@keyframes dsh-cursor-smooth{0%,20%{opacity:1}60%,100%{opacity:0}}',
  '@media (prefers-reduced-motion:reduce){.dsh-gcursor{animation:none!important;transition:none!important}}',
].join('\n')

export interface SmoothCursorOptions {
  durationMs?: number
  blink?: boolean
}

export function installSmoothInputCursor(options: SmoothCursorOptions = {}): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  const runtimeWindow = window as RuntimeWindow
  if (runtimeWindow[RUNTIME_KEY]) return () => {}
  const style = document.getElementById(STYLE_ID) ?? document.createElement('style')
  style.id = STYLE_ID
  style.dataset.plugin = 'dsh-smooth-cursor'
  style.dataset.pluginCss = STYLE_ID
  const duration = options.durationMs ?? CARET_TRANSITION_MS
  style.textContent = CSS.replace(`translate ${CARET_TRANSITION_MS}ms`, `translate ${duration}ms`)
  if (!style.isConnected) document.head.appendChild(style)

  const anchorSupported = !!window.CSS?.supports?.('anchor-name', '--dsh-caret-probe')
    && window.CSS.supports('position-anchor', '--dsh-caret-probe')
    && window.CSS.supports('left', 'anchor(left)')
  const anchorName = `--dsh-caret-${++anchorSequence}`
  let carrier: HTMLDivElement | undefined
  let binding: { field: CursorField; value: string; priority: string; applied: string } | undefined
  const releaseAnchor = (): void => {
    if (!binding) return
    const { field, value, priority, applied } = binding
    if (field.style.getPropertyValue('anchor-name') === applied
      && field.style.getPropertyPriority('anchor-name') === priority) {
      if (value) field.style.setProperty('anchor-name', value, priority)
      else field.style.removeProperty('anchor-name')
    }
    binding = undefined
  }
  const bindAnchor = (field: CursorField): void => {
    if (!anchorSupported || binding?.field === field) return
    releaseAnchor()
    const value = field.style.getPropertyValue('anchor-name')
    const priority = field.style.getPropertyPriority('anchor-name')
    // Do not hide an anchor supplied by Host CSS while this field is focused.
    // Removing our inline declaration later restores that stylesheet naturally.
    const prior = value.trim() || getComputedStyle(field).getPropertyValue('anchor-name').trim()
    const applied = prior.startsWith('--') && window.CSS.supports('anchor-name', prior)
      ? `${prior}, ${anchorName}` : anchorName
    field.style.setProperty('anchor-name', applied, priority)
    binding = { field, value, priority, applied: field.style.getPropertyValue('anchor-name') }
  }
  let cursor: HTMLDivElement | undefined
  let activeField: CursorField | undefined
  let composingField: CursorField | undefined
  let nativeFallbackField: CursorField | undefined
  const setNativeFallback = (field?: CursorField): void => {
    if (nativeFallbackField === field) return
    nativeFallbackField?.removeAttribute(NATIVE_FALLBACK_ATTRIBUTE)
    nativeFallbackField = field
    field?.setAttribute(NATIVE_FALLBACK_ATTRIBUTE, '')
  }
  const clearComposition = (): void => {
    composingField?.removeAttribute('data-dsh-smooth-composing')
    composingField = undefined
  }
  let frame = 0
  let dirty = false
  let snap = true
  let following = false
  let lastMotionAt: number | undefined
  let lastBox: DOMRect | undefined
  let measuredBox: DOMRect | undefined
  /** Last measured caret position, in viewport coordinates. */
  let target: CaretGeometry | undefined
  /** Latest CSS destination (not the browser's interpolated painted position).
   * Local to the carrier with native anchors, viewport coordinates otherwise. */
  let renderedTarget: CaretGeometry | undefined
  let measuredScrollLeft = 0
  let measuredScrollTop = 0
  let blinkTimer: ReturnType<typeof setTimeout> | undefined
  let snapshot: unknown[] = []
  let revision = 0
  let fieldResizeObserver: ResizeObserver | undefined
  const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)')
  let reducedMotion = motionQuery?.matches ?? false
  const mutations = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(records => {
    if (records.length) { revision++; scheduleUpdate() }
  })

  const getCursor = (): HTMLDivElement => {
    if (!cursor) {
      cursor = document.createElement('div')
      cursor.className = `${CURSOR_CLASS} dsh-hidden dsh-moving`
      if (anchorSupported) {
        carrier = document.createElement('div')
        carrier.className = `${CURSOR_CLASS}-carrier`
        carrier.style.cssText = 'position:fixed;width:0;height:0;pointer-events:none;z-index:2147483647;left:anchor(left);top:anchor(top)'
        carrier.style.setProperty('position-anchor', anchorName)
        if (window.CSS.supports('position-visibility', 'anchors-visible')) carrier.style.setProperty('position-visibility', 'anchors-visible')
        cursor.style.position = 'absolute'
        carrier.appendChild(cursor)
        document.body.appendChild(carrier)
      } else document.body.appendChild(cursor)
    }
    return cursor
  }

  const writeCursor = (geometry: CaretGeometry, animate = false): void => {
    if (!cursor) return
    // Unlike a JS chase loop, CSS interrupted transitions start at the currently
    // painted position, including when another input arrives before 80ms elapses.
    cursor.style.transitionProperty = animate ? '' : 'none'
    cursor.style.translate = `${geometry.x}px ${geometry.y}px`
    cursor.style.width = `${geometry.width}px`
    cursor.style.height = `${geometry.height}px`
  }

  /** Map a viewport position into the overlay's own coordinate space. */
  const toStyleSpace = (position: CaretGeometry, box: DOMRect): CaretGeometry => anchorSupported
    ? { x: position.x - box.left, y: position.y - box.top, width: position.width, height: position.height }
    : { x: position.x, y: position.y, width: position.width, height: position.height }

  const stopBlinking = (): void => {
    if (blinkTimer !== undefined) clearTimeout(blinkTimer)
    blinkTimer = undefined
    cursor?.classList.remove('dsh-smooth-blink')
  }

  /** Restore the upstream smooth blink after typing/navigation has stopped. */
  const queueBlinking = (): void => {
    if (reducedMotion || options.blink === false) return
    stopBlinking()
    cursor?.classList.add('dsh-moving')
    blinkTimer = setTimeout(() => {
      blinkTimer = undefined
      if (!cursor || cursor.classList.contains('dsh-hidden') || composingField === activeField) return
      cursor.classList.remove('dsh-moving')
      cursor.classList.add('dsh-smooth-blink')
    }, BLINK_DELAY_MS)
  }

  const markMoving = (): void => {
    if (!cursor) return
    cursor.classList.remove('dsh-smooth-blink')
    cursor.classList.add('dsh-moving')
    queueBlinking()
  }

  // No CE text traversal: node identity matters even at equal offsets. Pending
  // mutation records are drained synchronously before deciding whether to read.
  const changed = (field: CursorField, checkScroll = false): boolean => {
    if (mutations?.takeRecords().length) revision++
    let next: unknown[]
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
      next = [field.value, field.selectionStart, field.selectionEnd, field.selectionDirection]
    } else {
      const selection = window.getSelection()
      next = [revision, selection?.anchorNode, selection?.anchorOffset, selection?.focusNode, selection?.focusOffset, selection?.isCollapsed]
    }
    const contentChanged = next.length + 2 !== snapshot.length || next.some((value, index) => value !== snapshot[index])
    const readScroll = !anchorSupported || dirty || checkScroll || contentChanged
    next.push(readScroll ? field.scrollLeft : snapshot[next.length], readScroll ? field.scrollTop : snapshot[next.length + 1])
    const differs = next.length !== snapshot.length || next.some((value, index) => value !== snapshot[index])
    snapshot = next
    return differs
  }

  const stop = (): void => {
    cancelAnimationFrame(frame)
    frame = 0
    following = false
    lastMotionAt = undefined
    clearComposition()
    setNativeFallback()
    if (cursor) cursor.style.transitionProperty = 'none'
    fieldResizeObserver?.disconnect()
    mutations?.disconnect()
    releaseAnchor()
    stopBlinking()
    cursor?.classList.remove('dsh-moving', 'dsh-jump')
    cursor?.classList.add('dsh-hidden')
  }

  const updateCursor = (field: CursorField, box: DOMRect): void => {
    const caret = getCursor()
    const position = measurePosition(field, box)
    if (!position || ![position.x, position.y, position.height, position.width].every(Number.isFinite)) {
      setNativeFallback(field)
      caret.style.transitionProperty = 'none'
      caret.classList.add('dsh-hidden')
      return
    }
    setNativeFallback()
    const positionGeometry: CaretGeometry = {
      x: Math.round(position.x * 10) / 10,
      y: Math.round(position.y * 10) / 10,
      width: position.width,
      height: position.height,
    }
    const carryX = measuredBox ? box.left - measuredBox.left : 0
    const carryY = measuredBox ? box.top - measuredBox.top : 0
    const scrolled = measuredBox !== undefined
      && (field.scrollLeft !== measuredScrollLeft || field.scrollTop !== measuredScrollTop)
    const resized = measuredBox !== undefined
      && (box.width !== measuredBox.width || box.height !== measuredBox.height)
    measuredScrollLeft = field.scrollLeft
    measuredScrollTop = field.scrollTop
    const same = target && Math.abs(target.x + carryX - positionGeometry.x) < 0.05
      && Math.abs(target.y + carryY - positionGeometry.y) < 0.05
      && target.width === positionGeometry.width && target.height === positionGeometry.height
    if (same && !snap && !scrolled && !resized && !caret.classList.contains('dsh-hidden')) {
      // Do not rewrite an unchanged destination: that would cancel an in-flight
      // browser transition while unrelated key/selection events arrive.
      if (carryX || carryY) {
        target = positionGeometry
        renderedTarget = toStyleSpace(positionGeometry, box)
        if (!anchorSupported) writeCursor(renderedTarget)
      }
      measuredBox = box
      return
    }
    const animate = renderedTarget !== undefined && !snap && !scrolled && !resized
      && !reducedMotion && !caret.classList.contains('dsh-hidden')
      && (anchorSupported || !(carryX || carryY))
    target = positionGeometry
    renderedTarget = toStyleSpace(positionGeometry, box)
    measuredBox = box
    caret.classList.remove('dsh-hidden')
    markMoving()
    // The target is set once. CSS, not per-frame JS writes, owns interpolation.
    writeCursor(renderedTarget, animate)
    snap = false
  }

  const runFrame = (time: number): void => {
    frame = 0
    if (cursor?.dataset.clearJump) {
      cursor.classList.remove('dsh-jump')
      delete cursor.dataset.clearJump
    }
    const field = activeField
    if (!field) return
    if (!field.isConnected || document.activeElement !== field || !isSupportedField(field)) {
      activeField = undefined
      stop()
      return
    }
    const contentChanged = changed(field)
    // Native anchoring carries position-only motion without any JS rect reads.
    const box = anchorSupported && !dirty && !contentChanged && lastBox ? lastBox : field.getBoundingClientRect()
    const moved = !lastBox || box.left !== lastBox.left || box.top !== lastBox.top
      || box.width !== lastBox.width || box.height !== lastBox.height
    if (lastMotionAt === undefined || moved || contentChanged) lastMotionAt = time
    if (dirty || contentChanged || (lastBox && (box.width !== lastBox.width || box.height !== lastBox.height))) {
      dirty = false
      updateCursor(field, box)
    }
    if (!anchorSupported && target && measuredBox && cursor) {
      const x = box.left - measuredBox.left
      const y = box.top - measuredBox.top
      // Upstream's `all` also includes transform. This transform carries the
      // container, not the text caret, so it must never acquire an 80ms lag.
      if (x || y) cursor.style.transitionProperty = 'none'
      cursor.style.transform = x || y ? `translate3d(${Number(x.toFixed(10))}px, ${Number(y.toFixed(10))}px, 0)` : ''
      cursor.classList.toggle('dsh-tracking', !!(x || y))
    }
    lastBox = box
    if (cursor?.classList.contains('dsh-jump') && !snap) {
      // Class is diagnostic only; no CSS transition depends on it.
      cursor.dataset.clearJump = 'true'
    }
    const quiet = lastMotionAt !== undefined && time - lastMotionAt < FOLLOW_QUIET_MS
    if (following && quiet) frame = requestAnimationFrame(runFrame)
    else following = false
  }

  const queueUpdate = (): void => {
    dirty = true
    if (!frame) frame = requestAnimationFrame(runFrame)
  }
  function scheduleUpdate(): void {
    queueUpdate()
    following = true
    lastMotionAt = undefined
    markMoving()
    getCursor()
  }
  const activateField = (field: CursorField): void => {
    if (activeField !== field) {
      stop()
      activeField = field
      lastBox = measuredBox = undefined
      target = undefined
      renderedTarget = undefined
      snapshot = []
      snap = true
      getCursor().classList.add('dsh-jump')
    }
    bindAnchor(field)
    fieldResizeObserver?.observe(field)
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) {
      mutations?.observe(field, { characterData: true, childList: true, subtree: true })
    }
    scheduleUpdate()
  }

  const onFocus = (event: FocusEvent): void => {
    const field = fieldOf(event.target)
    if (field) activateField(field)
  }
  const onBlur = (event: FocusEvent): void => {
    if (!activeField || (event.target !== activeField && fieldOf(event.target) !== activeField)) return
    activeField = undefined
    stop()
  }
  const onFieldEvent = (event: Event): void => {
    const field = fieldOf(event.target)
    if (!field) return
    if (event.type === 'click') delete getCursor().dataset.clearJump
    activateField(field)
  }
  const onAnyChange = (): void => { if (activeField) scheduleUpdate() }
  const onScroll = (event: Event): void => {
    const source = event.target
    if (activeField && (source === document || source === window
      || (source instanceof Element && (source.contains(activeField) || activeField.contains(source))))) {
      snap = true
      queueUpdate()
    }
  }
  const onLayoutChange = (): void => {
    if (!activeField) return
    snap = true
    scheduleUpdate()
  }
  const onCompositionStart = (event: Event): void => {
    const field = fieldOf(event.target)
    if (!field) return
    // Keep the real editor and its selection untouched: they still own the
    // composition text and native candidate-window placement. Only caret paint
    // is replaced, so preedit updates can use the same transition as typing.
    activateField(field)
    clearComposition()
    composingField = field
    field.setAttribute('data-dsh-smooth-composing', '')
    stopBlinking()
    getCursor().classList.add('dsh-moving')
  }
  const onCompositionEnd = (event: Event): void => {
    if (!composingField || (event.target !== composingField
      && !(event.target instanceof Node && composingField.contains(event.target)))) return
    // Eligibility may change before compositionend (readonly, disabled, native
    // opt-out). Match the original field identity so its state cannot get stuck.
    clearComposition()
    // The committed glyph can have a different width from its pinyin preedit.
    // Retarget from the currently painted caret; never hide/snap at commit.
    if (activeField && isSupportedField(activeField)) activateField(activeField)
    else {
      activeField = undefined
      stop()
    }
  }
  const onLayoutTransitionEnd = (event: Event): void => {
    if (activeField && event.target instanceof Element && event.target.contains(activeField)) onLayoutChange()
  }
  const onMotionChange = (event: MediaQueryListEvent): void => {
    reducedMotion = event.matches
    if (!reducedMotion) return
    if (renderedTarget) writeCursor(renderedTarget)
    stopBlinking()
    cursor?.classList.add('dsh-moving')
  }
  motionQuery?.addEventListener?.('change', onMotionChange)
  // ResizeObserver also notifies on observe(), even without a size change.
  // Remeasure, but let the actual box comparison decide whether to snap so an
  // initial/duplicate notification cannot cancel an ordinary typing transition.
  if (typeof ResizeObserver !== 'undefined') fieldResizeObserver = new ResizeObserver(onAnyChange)
  document.addEventListener('focus', onFocus, true)
  document.addEventListener('blur', onBlur, true)
  for (const event of ['input', 'keyup', 'keydown', 'click', 'compositionupdate']) document.addEventListener(event, onFieldEvent, true)
  document.addEventListener('compositionstart', onCompositionStart, true)
  document.addEventListener('compositionend', onCompositionEnd, true)
  document.addEventListener('selectionchange', onAnyChange)
  document.addEventListener('scroll', onScroll, true)
  document.addEventListener('transitionend', onLayoutTransitionEnd, true)
  document.addEventListener('transitioncancel', onLayoutTransitionEnd, true)
  window.addEventListener('resize', onLayoutChange)
  const driftTimer = setInterval(() => {
    if (activeField && (!activeField.isConnected || document.activeElement !== activeField || !isSupportedField(activeField))) {
      activeField = undefined
      stop()
    }
    const focused = fieldOf(document.activeElement)
    if (!activeField && focused && !composingField) activateField(focused)
    const field = activeField
    if (!field || frame) return
    if (changed(field, true)) scheduleUpdate()
    else if (!anchorSupported && lastBox) {
      const box = field.getBoundingClientRect()
      if (box.left !== lastBox.left || box.top !== lastBox.top || box.width !== lastBox.width || box.height !== lastBox.height) scheduleUpdate()
    }
  }, 300)
  const runtime: SmoothCursorRuntime = {
    dispose: () => {
      document.removeEventListener('focus', onFocus, true)
      document.removeEventListener('blur', onBlur, true)
      for (const event of ['input', 'keyup', 'keydown', 'click', 'compositionupdate']) document.removeEventListener(event, onFieldEvent, true)
      document.removeEventListener('compositionstart', onCompositionStart, true)
      document.removeEventListener('compositionend', onCompositionEnd, true)
      document.removeEventListener('selectionchange', onAnyChange)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('transitionend', onLayoutTransitionEnd, true)
      document.removeEventListener('transitioncancel', onLayoutTransitionEnd, true)
      window.removeEventListener('resize', onLayoutChange)
      motionQuery?.removeEventListener?.('change', onMotionChange)
      activeField = undefined
      stop()
      clearInterval(driftTimer)
      stopBlinking()
      cursor?.remove()
      carrier?.remove()
      disposeCursorGeometry(document)
      style.remove()
      if (runtimeWindow[RUNTIME_KEY] === runtime) delete runtimeWindow[RUNTIME_KEY]
    },
  }
  runtimeWindow[RUNTIME_KEY] = runtime
  const focused = fieldOf(document.activeElement)
  if (focused) activateField(focused)
  return runtime.dispose
}
