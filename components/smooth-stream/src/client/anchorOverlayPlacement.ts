/**
 * Keep DSH's composer statistics dialogs attached to the pill that opened them.
 *
 * The Host renders them as `document.body` portals placed by CSS Anchor
 * Positioning: the panel carries an inline `position-anchor` and the Host sheet
 * writes TWO vertical declarations at once — `top: max(12px,
 * var(--dsh-frame-overlay-top, 12px))` as the window clamp and
 * `bottom: max(12px, calc(anchor(top) + 8px))` as the actual placement — while
 * `height: fit-content` makes that pair over-constrained.
 *
 * Chromium 143 resolved the pair in favour of the anchor, so the dialog grew
 * upward from its pill. Newer kernels (the Electron desktop shell's Chromium
 * 152/157; reproduced standalone) resolve it in favour of `top`, which pins the
 * dialog to the window's overlay top: it reads as if the panel had been taken
 * out of the composer and moved into the scrolling transcript.
 *
 * The CSS rule below releases the `top` half for the dialog families that
 * declare the stable content markers. The placement pass is the load-bearing
 * half: it writes the dialog's insets itself from its anchor's live viewport
 * box, so the result no longer depends on which declaration a given engine
 * prefers, on `position-try-fallbacks`, or on compositor shifts.
 *
 * Only composer surfaces are placed: the anchor must be a statistics pill or
 * live inside the composer card. Menus and popovers keep their own placement —
 * they can legitimately open BELOW the trigger through a position-try fallback.
 */
const TAG_ID = 'dsh-smooth-stream/anchor-overlay-placement.css'
const PLUGIN = 'dsh-smooth-stream'
const MARGIN = 8
const VIEWPORT_PAD = 12
const CANDIDATE = 'body > [role="dialog"][style*="position-anchor"]'
const RULE = [
  '[role="dialog"][style*="position-anchor"]:has([data-session-stats-usage]),',
  '[role="dialog"][style*="position-anchor"]:has([data-session-stats-details]) {',
  '  top: auto !important;',
  '}',
].join('\n')

/** Every anchor name the element publishes (a list may carry several). */
function anchorNames(el: Element): string[] {
  const computed = getComputedStyle(el).getPropertyValue('anchor-name')
  const inline = el instanceof HTMLElement ? el.style.getPropertyValue('anchor-name') : ''
  return `${computed},${inline}`
    .split(',')
    .map(name => name.trim())
    .filter(name => name !== '' && name !== 'none')
}

/**
 * The composer stack around the input card: the card itself, the docks under it
 * (statistics, context pressure) and the seat that holds both. Anchors live on
 * any of its controls, not only inside the card.
 */
function composerRegion(): Element | null {
  const card = document.querySelector<HTMLElement>('[data-composer-card]')
  if (card !== null) {
    let element: Element = card
    for (let step = 0; step < 4 && element.parentElement !== null; step += 1) {
      element = element.parentElement
    }
    return element
  }
  return document.querySelector('[data-slot*="composer"], [data-slot*="conversation.input"]')
}

/** The element the dialog is anchored to, resolved through its own anchor name. */
function anchorElement(panel: HTMLElement): HTMLElement | null {
  const wanted = getComputedStyle(panel).getPropertyValue('position-anchor').trim()
  if (wanted === '') return null
  // The statistics pills are a handful of elements and answer most dialogs.
  for (const pill of document.querySelectorAll<HTMLElement>('[data-composer-stat]')) {
    if (anchorNames(pill).includes(wanted)) return pill
  }
  // Context pressure, permission and the rest of the composer controls live in
  // the composer stack around the card.
  const region = composerRegion()
  if (region === null) return null
  for (const element of region.querySelectorAll<HTMLElement>('*')) {
    if (anchorNames(element).includes(wanted)) return element
  }
  // Last resort for markup where the anchor name is not readable: an expanded
  // control in the composer stack is the trigger that opened this dialog.
  return region.querySelector<HTMLElement>('[aria-expanded="true"]')
}

/** Which statistics control opened this dialog, when it carries the markers. */
function statsKind(panel: HTMLElement): string | null {
  if (panel.querySelector('[data-session-stats-usage]') !== null) return 'usage'
  if (panel.querySelector('[data-session-stats-details]') !== null) return 'activity'
  return null
}

/**
 * Place one open composer dialog above its anchor.
 *
 * The insets are written against the panel's own containing block rather than
 * the viewport: the engine may resolve `position: fixed` against a transformed
 * ancestor, so the block's origin is measured first (neutral insets, one layout
 * pass) and subtracted from the wanted viewport coordinates.
 * @param panel - the body-portal dialog element.
 * @returns the applied gap between the panel's bottom and the anchor's top, or
 *   null when the dialog is not a composer dialog (or has not laid out yet).
 */
export function placeStatsDialog(panel: HTMLElement): number | null {
  const kind = statsKind(panel)
  const anchor = kind !== null
    ? document.querySelector<HTMLElement>(`[data-composer-stat="${kind}"]`) ?? anchorElement(panel)
    : anchorElement(panel)
  if (anchor === null) return null
  // Both lookups above are composer-scoped by construction; anything else is a
  // menu or a page-level popover and keeps the Host's own placement.
  if (kind === null && !anchor.hasAttribute('data-composer-stat')
    && composerRegion()?.contains(anchor) !== true) return null
  panel.style.setProperty('top', '0px', 'important')
  panel.style.setProperty('bottom', 'auto', 'important')
  panel.style.setProperty('left', '0px', 'important')
  panel.style.setProperty('right', 'auto', 'important')
  // Reading after the neutral write resolves the containing block origin and
  // the dialog's natural height in one forced layout.
  const box = panel.getBoundingClientRect()
  const pill = anchor.getBoundingClientRect()
  if (box.width <= 0 || box.height <= 0 || pill.width <= 0) return null
  let top = pill.top - MARGIN - box.height
  if (top < VIEWPORT_PAD) top = Math.min(pill.bottom + MARGIN, window.innerHeight - VIEWPORT_PAD - box.height)
  top = Math.max(VIEWPORT_PAD, Math.min(top, window.innerHeight - VIEWPORT_PAD - box.height))
  const left = Math.max(VIEWPORT_PAD, Math.min(pill.left, window.innerWidth - VIEWPORT_PAD - box.width))
  panel.style.setProperty('top', `${Math.round(top - box.top)}px`, 'important')
  panel.style.setProperty('left', `${Math.round(left - box.left)}px`, 'important')
  panel.style.setProperty('height', 'fit-content', 'important')
  return Math.round(pill.top - (top + box.height))
}

/**
 * Install the stylesheet for the current document.
 * @returns disposer that removes the rule when this plugin created the sheet.
 */
export function installAnchorOverlayPlacement(): () => void {
  if (typeof document === 'undefined' || document.head === null) return () => {}
  let tag = document.head.querySelector<HTMLStyleElement>(
    `style[data-plugin-css="${TAG_ID}"]`,
  )
  const created = tag === null
  if (tag === null) {
    tag = document.createElement('style')
    tag.dataset.plugin = PLUGIN
    tag.dataset.pluginCss = TAG_ID
    document.head.appendChild(tag)
  }
  tag.textContent = RULE
  return () => {
    if (!created) return
    tag.remove()
  }
}

/**
 * Keep every open composer dialog placed above its anchor.
 * The Host mounts the dialog on open and removes it on dismiss, so the body's
 * child list is the whole lifecycle.
 * @returns disposer that stops observing and removes the installed sheet.
 */
export function installStatsDialogPlacement(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  const disposeSheet = installAnchorOverlayPlacement()
  const placeAll = (): void => {
    for (const panel of document.querySelectorAll<HTMLElement>(CANDIDATE)) placeStatsDialog(panel)
  }
  // A dialog whose content has not laid out yet reports a zero box; one more
  // pass on the next frame catches it after the commit paints.
  const placeSoon = (panel: HTMLElement): void => {
    if (placeStatsDialog(panel) !== null) return
    requestAnimationFrame(() => { placeStatsDialog(panel) })
  }
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof HTMLElement && node.matches(CANDIDATE)) placeSoon(node)
      }
    }
  })
  observer.observe(document.body, { childList: true })
  window.addEventListener('resize', placeAll)
  placeAll()
  return () => {
    observer.disconnect()
    window.removeEventListener('resize', placeAll)
    disposeSheet()
  }
}
