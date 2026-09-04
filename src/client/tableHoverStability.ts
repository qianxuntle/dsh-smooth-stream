/**
 * Keep Harness wide Markdown tables layout-stable when their horizontal
 * scrollbar is revealed on hover/focus.
 *
 * The host reserves `--dsh-scrollbar-width` below a resting `.md-table-wide`
 * and removes that padding when `overflow-x: auto` reveals the bar. That is
 * stable for classic scrollbars, but overlay scrollbars consume no layout
 * space: the padding removal then shrinks the message by 8px and the
 * conversation jumps. Measure the browser's actual horizontal gutter and
 * override only conversation tables with that value.
 */

export const TABLE_HOVER_STABILITY_STYLE_ID = 'dsh-smooth-stream-table-hover-stability'
export const TABLE_HOVER_STABILITY_SELECTOR = '[data-conversation-scroll] .md-table-wide'

/** Actual horizontal scrollbar space consumed inside one overflow probe. */
export function horizontalScrollbarGutter(element: Pick<HTMLElement, 'offsetHeight' | 'clientHeight'>): number {
  return Math.max(0, Math.round(element.offsetHeight - element.clientHeight))
}

/** Measure classic-vs-overlay scrollbar geometry in the current document. */
export function measureHorizontalScrollbarGutter(doc: Document = document): number {
  const probe = doc.createElement('div')
  probe.setAttribute('aria-hidden', 'true')
  probe.style.cssText = [
    'position:fixed',
    'left:-10000px',
    'top:-10000px',
    'width:100px',
    'height:100px',
    'overflow:scroll',
    'visibility:hidden',
    'pointer-events:none',
  ].join(';')
  ;(doc.body ?? doc.documentElement).appendChild(probe)
  const gutter = horizontalScrollbarGutter(probe)
  probe.remove()
  return gutter
}

/** Install the scoped runtime metric and keep it current across window moves/zoom. */
export function installTableHoverStability(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}

  const style = document.getElementById(TABLE_HOVER_STABILITY_STYLE_ID) ?? document.createElement('style')
  style.id = TABLE_HOVER_STABILITY_STYLE_ID
  if (!style.isConnected) document.head.appendChild(style)

  let frame: number | null = null
  const measure = (): void => {
    frame = null
    const gutter = measureHorizontalScrollbarGutter()
    style.textContent = `${TABLE_HOVER_STABILITY_SELECTOR}{--dsh-scrollbar-width:${gutter}px}`
  }
  const onResize = (): void => {
    if (frame === null) frame = requestAnimationFrame(measure)
  }

  measure()
  window.addEventListener('resize', onResize)
  return () => {
    window.removeEventListener('resize', onResize)
    if (frame !== null) cancelAnimationFrame(frame)
    style.remove()
  }
}
