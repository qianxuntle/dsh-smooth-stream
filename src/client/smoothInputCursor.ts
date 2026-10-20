import { INPUT_SELECTOR, fieldOf, isSupportedField, type CursorField } from './smoothCursorFields.ts'
import { measurePosition } from './smoothCursorGeometry.ts'

/*
 * The caret is a fixed overlay drawn at the measured text position.
 *
 * Its motion model comes from obsidian-smooth-cursor (MIT) instead of a
 * fixed-duration easing tween: every animation frame does
 *
 *     current += (target - current) * factor,   factor = 16 / duration
 *
 * so the first frame already covers ~27% of the distance for normal movement
 * (~53% while typing) and the remainder decays geometrically. That reads as
 * "no lag" - there is no easing tail to sit through - while still being smooth.
 * Idle state uses a breathing opacity pulse instead of a blink.
 */

const STYLE_ID = 'dsh-input-smooth'
const CURSOR_CLASS = 'dsh-gcursor'
let anchorSequence = 0
const RUNTIME_KEY = '__dshSmoothInputCursorRuntime__'
const FOLLOW_QUIET_MS = 500

/** Exponential follow: normal movement 60ms, typing 30ms (reference defaults). */
const NORMAL_DURATION_MS = 60
const TYPING_DURATION_MS = 30
const TYPING_WINDOW_MS = 250
const STOP_DISTANCE_PX = 0.5
const STOP_DIMENSION_PX = 0.1

/** Breathing pulse while idle, paused while the caret moves. */
const CURSOR_OPACITY = 0.8
const BREATH_MIN_OPACITY = 0.3
const BREATH_DELAY_MS = 260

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
  // 2) Hand it back while an IME composes.
  `${INPUT_SELECTOR.split(',').map(selector => `${selector}[data-dsh-smooth-composing]`).join(',')}{caret-color:auto!important}`,
  '[data-composer-card] textarea::placeholder,[data-question-key] input[type=text]::placeholder{transition:opacity .2s ease}',
  '[data-composer-card] textarea:focus::placeholder,[data-question-key] input[type=text]:focus::placeholder{opacity:.4}',
  // 3) The synthetic caret. The breathing animation owns opacity while idle; the
  //    `dsh-moving` class pins it back to full strength during movement.
  `.${CURSOR_CLASS}{position:fixed;pointer-events:none;z-index:2147483647;width:2px;height:1.2em;background:var(--dsw-alias-brand-primary,#4f6ef7);border-radius:1px;opacity:${CURSOR_OPACITY};will-change:left,top}`,
  `.${CURSOR_CLASS}.dsh-hidden{opacity:0!important}`,
  `.${CURSOR_CLASS}.dsh-moving{animation:none;opacity:${CURSOR_OPACITY}}`,
  `.${CURSOR_CLASS}.dsh-breathing{animation:dsh-cursor-breathe 1.6s ease-in-out infinite}`,
  `@keyframes dsh-cursor-breathe{0%,100%{opacity:${CURSOR_OPACITY}}50%{opacity:${BREATH_MIN_OPACITY}}}`,
  '@media (prefers-reduced-motion:reduce){.dsh-gcursor{animation:none!important}}',
].join('\n')

export function installSmoothInputCursor(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  const runtimeWindow = window as RuntimeWindow
  if (runtimeWindow[RUNTIME_KEY]) return () => {}
  const style = document.getElementById(STYLE_ID) ?? document.createElement('style')
  style.id = STYLE_ID
  style.dataset.plugin = 'dsh-smooth-stream'
  style.dataset.pluginCss = STYLE_ID
  style.textContent = CSS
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
  let frame = 0
  let dirty = false
  let snap = true
  let following = false
  let lastMotionAt: number | undefined
  let lastBox: DOMRect | undefined
  let measuredBox: DOMRect | undefined
  /** Last measured caret position, in viewport coordinates. */
  let target: CaretGeometry | undefined
  /** Where the overlay is currently painted (style coordinates: local to the
   *  carrier when native anchors are available, absolute otherwise). */
  let rendered: CaretGeometry | undefined
  /** The painted position an exponential follow is converging to. */
  let renderedTarget: CaretGeometry | undefined
  let animating = false
  let lastTypingAt = 0
  let breathTimer: ReturnType<typeof setTimeout> | undefined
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

  const writeCursor = (geometry: CaretGeometry): void => {
    if (!cursor) return
    cursor.style.left = `${geometry.x}px`
    cursor.style.top = `${geometry.y}px`
    cursor.style.width = `${geometry.width}px`
    cursor.style.height = `${geometry.height}px`
  }

  /** Map a viewport position into the overlay's own coordinate space. */
  const toStyleSpace = (position: CaretGeometry, box: DOMRect): CaretGeometry => anchorSupported
    ? { x: position.x - box.left, y: position.y - box.top, width: position.width, height: position.height }
    : { x: position.x, y: position.y, width: position.width, height: position.height }

  const stopBreathing = (): void => {
    if (breathTimer !== undefined) clearTimeout(breathTimer)
    breathTimer = undefined
    cursor?.classList.remove('dsh-breathing')
  }

  /** Restart the idle breathing pulse once the caret has been still for a bit. */
  const queueBreathing = (): void => {
    if (reducedMotion) return
    stopBreathing()
    cursor?.classList.add('dsh-moving')
    breathTimer = setTimeout(() => {
      breathTimer = undefined
      if (animating || !cursor || cursor.classList.contains('dsh-hidden')) return
      cursor.classList.remove('dsh-moving')
      cursor.classList.add('dsh-breathing')
    }, BREATH_DELAY_MS)
  }

  const markMoving = (): void => {
    if (!cursor) return
    cursor.classList.remove('dsh-breathing')
    cursor.classList.add('dsh-moving')
    queueBreathing()
  }

  // No CE text traversal: node identity matters even at equal offsets. Pending
  // mutation records are drained synchronously before deciding whether to read.
  const changed = (field: CursorField): boolean => {
    if (mutations?.takeRecords().length) revision++
    let next: unknown[]
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
      next = [field.value, field.selectionStart, field.selectionEnd, field.selectionDirection, field.scrollLeft, field.scrollTop]
    } else {
      const selection = window.getSelection()
      next = [revision, selection?.anchorNode, selection?.anchorOffset, selection?.focusNode, selection?.focusOffset, selection?.isCollapsed, field.scrollLeft, field.scrollTop]
    }
    const differs = next.length !== snapshot.length || next.some((value, index) => value !== snapshot[index])
    snapshot = next
    return differs
  }

  const stop = (): void => {
    cancelAnimationFrame(frame)
    frame = 0
    following = false
    lastMotionAt = undefined
    animating = false
    fieldResizeObserver?.disconnect()
    mutations?.disconnect()
    releaseAnchor()
    stopBreathing()
    cursor?.classList.remove('dsh-moving', 'dsh-jump')
    cursor?.classList.add('dsh-hidden')
  }

  /** One exponential step towards the target. Returns true while still moving. */
  const stepFollow = (): boolean => {
    if (!animating || !rendered || !renderedTarget) return false
    const typing = performance.now() - lastTypingAt < TYPING_WINDOW_MS
    const duration = typing ? TYPING_DURATION_MS : NORMAL_DURATION_MS
    const factor = Math.min(1, 16 / Math.max(duration, 16))
    rendered.x += (renderedTarget.x - rendered.x) * factor
    rendered.y += (renderedTarget.y - rendered.y) * factor
    rendered.width += (renderedTarget.width - rendered.width) * factor
    rendered.height += (renderedTarget.height - rendered.height) * factor
    const dx = renderedTarget.x - rendered.x
    const dy = renderedTarget.y - rendered.y
    const dw = renderedTarget.width - rendered.width
    const dh = renderedTarget.height - rendered.height
    writeCursor(rendered)
    if (dx * dx + dy * dy < STOP_DISTANCE_PX * STOP_DISTANCE_PX
      && dw * dw + dh * dh < STOP_DIMENSION_PX * STOP_DIMENSION_PX) {
      rendered = { ...renderedTarget }
      writeCursor(rendered)
      animating = false
      queueBreathing()
      return false
    }
    return true
  }

  const updateCursor = (field: CursorField, box: DOMRect): void => {
    const caret = getCursor()
    const position = measurePosition(field, box)
    if (!position || ![position.x, position.y, position.height, position.width].every(Number.isFinite)) {
      animating = false
      caret.classList.add('dsh-hidden')
      return
    }
    const positionGeometry: CaretGeometry = {
      x: Math.round(position.x * 10) / 10,
      y: Math.round(position.y * 10) / 10,
      width: position.width,
      height: position.height,
    }
    const carryX = measuredBox ? box.left - measuredBox.left : 0
    const carryY = measuredBox ? box.top - measuredBox.top : 0
    const same = target && Math.abs(target.x + carryX - positionGeometry.x) < 0.05
      && Math.abs(target.y + carryY - positionGeometry.y) < 0.05
      && target.width === positionGeometry.width && target.height === positionGeometry.height
    if (same && !snap && !caret.classList.contains('dsh-hidden')) {
      // The field moved but the caret did not move inside it: adopt the new
      // absolute position without animating (the offsets are unchanged).
      if (carryX || carryY) {
        target = positionGeometry
        renderedTarget = toStyleSpace(positionGeometry, box)
        rendered = { ...renderedTarget }
        writeCursor(rendered)
      }
      measuredBox = box
      return
    }
    target = positionGeometry
    renderedTarget = toStyleSpace(positionGeometry, box)
    measuredBox = box
    const wasHidden = caret.classList.contains('dsh-hidden')
    caret.classList.remove('dsh-hidden')
    markMoving()
    if (!rendered || snap || wasHidden || reducedMotion) {
      // First appearance (or an explicit jump): place it, never fly in from the
      // previous field or the viewport origin.
      rendered = { ...renderedTarget }
      writeCursor(rendered)
      animating = false
      snap = false
      queueBreathing()
      return
    }
    snap = false
    animating = true
  }

  const runFrame = (time: number): void => {
    frame = 0
    if (cursor?.dataset.clearJump) {
      cursor.classList.remove('dsh-jump')
      delete cursor.dataset.clearJump
    }
    const field = activeField
    if (!field || field === composingField) return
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
      cursor.style.transform = x || y ? `translate3d(${Number(x.toFixed(10))}px, ${Number(y.toFixed(10))}px, 0)` : ''
      cursor.classList.toggle('dsh-tracking', !!(x || y))
    }
    lastBox = box
    if (cursor?.classList.contains('dsh-jump') && !snap) {
      // Class is diagnostic only; no CSS transition depends on it.
      cursor.dataset.clearJump = 'true'
    }
    const stillAnimating = stepFollow()
    const quiet = lastMotionAt !== undefined && time - lastMotionAt < FOLLOW_QUIET_MS
    if (stillAnimating || (following && quiet)) frame = requestAnimationFrame(runFrame)
    else {
      following = false
      if (!stillAnimating) queueBreathing()
    }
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
      rendered = renderedTarget = undefined
      snapshot = []
      snap = true
      getCursor().classList.add('dsh-jump')
    }
    if (field === composingField) return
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
    composingField?.removeAttribute('data-dsh-smooth-composing')
    composingField = activeField = undefined
    stop()
  }
  const onFieldEvent = (event: Event): void => {
    const field = fieldOf(event.target)
    if (!field) return
    if (event.type === 'input') lastTypingAt = performance.now()
    if (event.type === 'click') delete getCursor().dataset.clearJump
    activateField(field)
  }
  const onAnyChange = (): void => { if (activeField) scheduleUpdate() }
  const onScroll = (event: Event): void => {
    const source = event.target
    if (activeField && (source === document || source === window
      || (source instanceof Element && (source.contains(activeField) || activeField.contains(source))))) queueUpdate()
  }
  const onCompositionStart = (event: Event): void => {
    const field = fieldOf(event.target)
    if (!field) return
    composingField?.removeAttribute('data-dsh-smooth-composing')
    composingField = field
    field.setAttribute('data-dsh-smooth-composing', '')
    activateField(field)
    stop()
  }
  const onCompositionEnd = (event: Event): void => {
    if (!composingField || fieldOf(event.target) !== composingField) return
    composingField.removeAttribute('data-dsh-smooth-composing')
    composingField = undefined
    snap = true
    getCursor().classList.add('dsh-jump')
    delete getCursor().dataset.clearJump
    if (activeField) activateField(activeField)
  }
  const onLayoutTransitionEnd = (event: Event): void => {
    if (activeField && event.target instanceof Element && event.target.contains(activeField)) scheduleUpdate()
  }
  const onMotionChange = (event: MediaQueryListEvent): void => {
    reducedMotion = event.matches
    if (!reducedMotion) return
    animating = false
    if (renderedTarget) {
      rendered = { ...renderedTarget }
      writeCursor(rendered)
    }
    stopBreathing()
    cursor?.classList.add('dsh-moving')
  }
  motionQuery?.addEventListener?.('change', onMotionChange)
  if (typeof ResizeObserver !== 'undefined') fieldResizeObserver = new ResizeObserver(onAnyChange)
  document.addEventListener('focus', onFocus, true)
  document.addEventListener('blur', onBlur, true)
  for (const event of ['input', 'keyup', 'keydown', 'click']) document.addEventListener(event, onFieldEvent, true)
  document.addEventListener('compositionstart', onCompositionStart, true)
  document.addEventListener('compositionend', onCompositionEnd, true)
  document.addEventListener('selectionchange', onAnyChange)
  document.addEventListener('scroll', onScroll, true)
  document.addEventListener('transitionend', onLayoutTransitionEnd, true)
  document.addEventListener('transitioncancel', onLayoutTransitionEnd, true)
  window.addEventListener('resize', onAnyChange)
  const driftTimer = setInterval(() => {
    if (activeField && (!activeField.isConnected || document.activeElement !== activeField || !isSupportedField(activeField))) {
      activeField = undefined
      stop()
    }
    const focused = fieldOf(document.activeElement)
    if (!activeField && focused && !composingField) activateField(focused)
    const field = activeField
    if (!field || composingField || frame) return
    if (changed(field)) scheduleUpdate()
    else if (!anchorSupported && lastBox) {
      const box = field.getBoundingClientRect()
      if (box.left !== lastBox.left || box.top !== lastBox.top || box.width !== lastBox.width || box.height !== lastBox.height) scheduleUpdate()
    }
  }, 300)
  const runtime: SmoothCursorRuntime = {
    dispose: () => {
      document.removeEventListener('focus', onFocus, true)
      document.removeEventListener('blur', onBlur, true)
      for (const event of ['input', 'keyup', 'keydown', 'click']) document.removeEventListener(event, onFieldEvent, true)
      document.removeEventListener('compositionstart', onCompositionStart, true)
      document.removeEventListener('compositionend', onCompositionEnd, true)
      document.removeEventListener('selectionchange', onAnyChange)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('transitionend', onLayoutTransitionEnd, true)
      document.removeEventListener('transitioncancel', onLayoutTransitionEnd, true)
      window.removeEventListener('resize', onAnyChange)
      motionQuery?.removeEventListener?.('change', onMotionChange)
      composingField?.removeAttribute('data-dsh-smooth-composing')
      activeField = composingField = undefined
      stop()
      clearInterval(driftTimer)
      stopBreathing()
      cursor?.remove()
      carrier?.remove()
      style.remove()
      if (runtimeWindow[RUNTIME_KEY] === runtime) delete runtimeWindow[RUNTIME_KEY]
    },
  }
  runtimeWindow[RUNTIME_KEY] = runtime
  const focused = fieldOf(document.activeElement)
  if (focused) activateField(focused)
  return runtime.dispose
}
