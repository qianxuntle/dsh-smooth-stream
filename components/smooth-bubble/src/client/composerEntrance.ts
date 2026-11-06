import { SEND_FLIGHT_MS, sendFlightEase } from './sendFlightGeometry.ts'

interface ComposerSnapshot {
  scope: HTMLElement
  phaseAttribute: string
  session: string | null
  card: HTMLElement
  rect: DOMRectReadOnly
}

/** Carry the resident composer through the first-send hero-to-active layout change. */
export function createComposerEntrance() {
  let snapshot: ComposerSnapshot | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  let stopMotion: (() => void) | undefined

  const clearSnapshot = (): void => {
    snapshot = undefined
    clearTimeout(expiry)
    expiry = undefined
  }
  const dispose = (): void => {
    clearSnapshot()
    stopMotion?.()
  }
  const capture = (card: HTMLElement | null | undefined): void => {
    if (card == null) return
    const content = card.closest<HTMLElement>('[data-conversation-content][data-content-phase]')
    const scope = content ?? card.closest<HTMLElement>('[data-phase="hero"]')
    const phaseAttribute = content === null ? 'data-phase' : 'data-content-phase'
    if (scope === null || scope.getAttribute(phaseAttribute) !== 'hero') return
    const rect = card.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    dispose()
    snapshot = { scope, phaseAttribute, session: scope.getAttribute('data-conversation-session'), card, rect }
    // A rejected send must not animate a later navigation out of the hero.
    expiry = setTimeout(clearSnapshot, 5000)
  }
  const reconcile = (): void => {
    const previous = snapshot
    if (previous === undefined) return
    const { scope, phaseAttribute, session } = previous
    if (!scope.isConnected || scope.getAttribute('data-conversation-session') !== session) {
      dispose()
      return
    }
    // Ignore settling and the editor's own data-phase attribute. The resident
    // Conversation content owns when its composer actually docks at the bottom.
    if (scope.getAttribute(phaseAttribute) !== 'active') return
    const card = scope.contains(previous.card) ? previous.card : scope.querySelector<HTMLElement>('[data-composer-card]')
    if (card === null || typeof card.animate !== 'function') { clearSnapshot(); return }
    const finalRect = card.getBoundingClientRect()
    if (finalRect.width <= 0 || finalRect.height <= 0) return
    const dx = previous.rect.left - finalRect.left
    const dy = previous.rect.top - finalRect.top
    clearSnapshot()
    if (dy >= -0.5) return
    const willChange = { value: card.style.getPropertyValue('will-change'), priority: card.style.getPropertyPriority('will-change') }
    const restore = (): void => {
      if (willChange.value === '') card.style.removeProperty('will-change')
      else card.style.setProperty('will-change', willChange.value, willChange.priority)
    }
    card.style.setProperty('will-change', willChange.value === '' || willChange.value === 'auto'
      ? 'translate' : `${willChange.value}, translate`, willChange.priority)
    const frames: Keyframe[] = []
    for (let index = 0; index <= 64; index++) {
      const progress = index / 64
      const remaining = 1 - sendFlightEase(progress)
      frames.push({ offset: progress, translate: `${dx * remaining}px ${dy * remaining}px` })
    }
    let animation: Animation
    try {
      // Invert the Host layout jump before paint, then move the actual editable
      // card to its native position. No cloned input or layout writes are needed.
      animation = card.animate(frames, {
        duration: SEND_FLIGHT_MS, easing: 'linear', fill: 'both', composite: 'add',
      })
    } catch { restore(); return }
    let active = true
    const stop = (): void => {
      if (!active) return
      active = false
      if (stopMotion === stop) stopMotion = undefined
      animation.cancel()
      restore()
    }
    stopMotion = stop
    animation.addEventListener('finish', stop, { once: true })
    animation.addEventListener('cancel', stop, { once: true })
  }
  return { capture, reconcile, dispose }
}
