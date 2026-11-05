/**
 * Keep Harness wide Markdown tables layout-stable when their horizontal
 * scrollbar is revealed on hover/focus.
 *
 * The host reserves padding below a resting `.md-table-wide`, then removes
 * it when `overflow-x: auto` reveals the bar. Chromium can paint that bar as
 * an overlay even when a synthetic `overflow: scroll` probe reports a gutter,
 * so metric-based compensation is not reliable: hover still shrinks the
 * message and leaving grows it again. Keep padding at zero in every state;
 * overflow may still switch for the existing reveal interaction, but the
 * table's layout height no longer participates in that state change.
 */

export const TABLE_HOVER_STABILITY_STYLE_ID = 'dsh-smooth-stream-table-hover-stability'
export const TABLE_HOVER_STABILITY_SELECTOR = '[data-conversation-scroll] .md-table-wide'
export const TABLE_HOVER_STABILITY_CSS = [
  `${TABLE_HOVER_STABILITY_SELECTOR},`,
  `${TABLE_HOVER_STABILITY_SELECTOR}:hover,`,
  `${TABLE_HOVER_STABILITY_SELECTOR}:focus-visible{padding-bottom:0!important}`,
].join('')

/** Install the scoped, state-invariant table padding override. */
export function installTableHoverStability(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}

  const style = document.getElementById(TABLE_HOVER_STABILITY_STYLE_ID) ?? document.createElement('style')
  style.id = TABLE_HOVER_STABILITY_STYLE_ID
  style.dataset.plugin = 'dsh-smooth-output'
  style.dataset.pluginCss = TABLE_HOVER_STABILITY_STYLE_ID
  if (!style.isConnected) document.head.appendChild(style)

  style.textContent = TABLE_HOVER_STABILITY_CSS
  return () => {
    style.remove()
  }
}
