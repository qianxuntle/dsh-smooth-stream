/**
 * Font and glyph measurement primitives for the smooth caret.
 *
 * Merged from the smooth-cursor-global plugin (MIT). Measure both the glyph ink
 * and the font box: the font box locates the baseline, the glyph ink decides the
 * visible caret height. Centering the ink by height alone makes the caret sit too
 * high in many fonts.
 */

export interface GlyphMetrics {
  actualAscent: number
  actualDescent: number
  fontAscent: number
  fontDescent: number
}

let measureContext: CanvasRenderingContext2D | null | undefined

/** The shared 2D context, or null where the environment has no canvas (jsdom). */
function context(): CanvasRenderingContext2D | null {
  if (measureContext === undefined) {
    try {
      const canvas = document.createElement('canvas')
      measureContext = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    } catch {
      measureContext = null
    }
  }
  return measureContext ?? null
}

/** The glyph whose ink the caret height is taken from. */
export function glyphSampleFor(el: HTMLElement): string {
  if (el instanceof HTMLInputElement && el.type === 'password') return 'H'
  const value = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
    ? el.value
    : el.textContent
  // Whitespace cannot match the CJK range: avoid copying a long field just to
  // remove spaces before asking whether it contains a CJK glyph.
  const visibleText = String(value || el.getAttribute('placeholder') || '')
  // CJK glyphs often come from a fallback font whose metrics differ from the
  // Latin face, so measure that face whenever the field uses it. Use the
  // script's body height rather than "Ag": the synthetic descender in "g" made
  // numeric and capital-only fields three pixels too tall.
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(visibleText) ? '国' : 'H'
}

export function fontGlyphMetrics(font: string, fontSize: number, sample: string): GlyphMetrics {
  const ink = context()
  if (ink === null) {
    return {
      actualAscent: fontSize * 0.8,
      actualDescent: fontSize * 0.2,
      fontAscent: fontSize * 0.8,
      fontDescent: fontSize * 0.2,
    }
  }
  ink.font = font
  const metrics = ink.measureText(sample)
  return {
    actualAscent: Number.isFinite(metrics.actualBoundingBoxAscent)
      ? metrics.actualBoundingBoxAscent : fontSize * 0.8,
    actualDescent: Number.isFinite(metrics.actualBoundingBoxDescent)
      ? metrics.actualBoundingBoxDescent : fontSize * 0.2,
    fontAscent: Number.isFinite(metrics.fontBoundingBoxAscent)
      ? metrics.fontBoundingBoxAscent : fontSize * 0.8,
    fontDescent: Number.isFinite(metrics.fontBoundingBoxDescent)
      ? metrics.fontBoundingBoxDescent : fontSize * 0.2,
  }
}

export interface RectLike {
  left: number
  top: number
  right?: number
  bottom?: number
  width?: number
  height?: number
}

/** A rect is usable when it is finite and covers some area. */
export function usableRect(rect: RectLike | null | undefined): boolean {
  return rect !== null && rect !== undefined
    && Number.isFinite(rect.left)
    && Number.isFinite(rect.top)
    && ((rect.width ?? 0) > 0 || (rect.height ?? 0) > 0)
}
