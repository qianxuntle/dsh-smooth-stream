import { INPUT_SELECTOR, fieldOf, signatureOf, type CursorField } from './smoothCursorFields.ts'
import { measurePosition } from './smoothCursorGeometry.ts'

/**
 * One smooth caret for every text field in the DSH page.
 *
 * Merged from the smooth-cursor-global plugin, which used to replace this caret
 * and hide it with `.dsh-gcursor{display:none!important}`: the native caret of every
 * supported control is hidden and a 2px bar is drawn in its place, at the exact
 * glyph metrics of the field it belongs to.
 *
 * The caret is a `position: fixed` overlay, so it only moves when something moves
 * it. Events alone are not enough: dropping the composer to the bottom of a new
 * conversation is an `element.animate()` transform, which fires no input, key,
 * selection, scroll or transition event and changes no size — so the drift guard,
 * the ResizeObserver and the transition listeners all stay silent while the
 * composer travels several hundred pixels. The per-frame carry at the bottom of
 * this file is what keeps the caret glued to its field through that, and it is the
 * reason this plugin owns the caret instead of delegating it to another one.
 */

const STYLE_ID = 'dsh-input-smooth'
const CURSOR_CLASS = 'dsh-gcursor'
const RUNTIME_KEY = '__dshSmoothInputCursorRuntime__'
const IDLE_ACTIVE_MS = 400
const DRIFT_POLL_MS = 300
const TRACKING_SETTLE_MS = 120
const FOLLOW_QUIET_MS = 500
const BLINK_MS = 500

interface SmoothCursorRuntime {
  dispose: () => void
}

type RuntimeWindow = Window & {
  [RUNTIME_KEY]?: SmoothCursorRuntime
}

const CSS = [
  // 1) Hide the native caret on every supported control, so fields rendered later
  //    are covered without the runtime having to see them at mount time.
  `${INPUT_SELECTOR}{caret-color:transparent!important}`,
  '[data-composer-card] textarea::placeholder,[data-question-key] input[type=text]::placeholder{transition:opacity .2s ease}',
  '[data-composer-card] textarea:focus::placeholder,[data-question-key] input[type=text]:focus::placeholder{opacity:.4}',
  // 2) The caret itself. Width and height are set per field by the geometry
  //    module; these values are only the fallback for the first frame.
  `.${CURSOR_CLASS}{position:fixed;pointer-events:none;width:2px;height:1.2em;background:var(--dsw-alias-brand-primary,#4f6ef7);border-radius:1px;z-index:2147483647;transition:left .05s linear,top .02s linear;will-change:left,top}`,
  `.${CURSOR_CLASS}.dsh-blink-off{opacity:0}`,
  // The transition smooths the caret between characters. While the field itself is
  // moving, that same transition would trail it by a frame or two, so the carry
  // turns it off and restores it once the field comes to rest.
  `.${CURSOR_CLASS}.dsh-tracking{transition:none}`,
  // Switching fields jumps rather than sliding across the page.
  `.${CURSOR_CLASS}.dsh-jump{transition:none!important}`,
  `.${CURSOR_CLASS}.dsh-active{opacity:1!important}`,
  `.${CURSOR_CLASS}.dsh-hidden{opacity:0!important}`,
  `@media (prefers-reduced-motion: reduce){.${CURSOR_CLASS}{transition:none}}`,
].join('\n')

export function installSmoothInputCursor(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}

  const runtimeWindow = window as RuntimeWindow
  if (runtimeWindow[RUNTIME_KEY]) return () => {}

  const style = document.getElementById(STYLE_ID) ?? document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  if (!style.isConnected) document.head.appendChild(style)

  let cursor: HTMLDivElement | undefined
  let activeField: CursorField | undefined
  let frame = 0
  let followFrame = 0
  let jumpFrame = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let trackingTimer: ReturnType<typeof setTimeout> | undefined
  let driftTimer: ReturnType<typeof setInterval> | undefined
  let blinkTimer: ReturnType<typeof setInterval> | undefined
  let lastActivityAt = 0
  let fieldResizeObserver: ResizeObserver | undefined
  let lastSignature: string | undefined
  // The field box the caret is currently drawn against, so a field that moves
  // without an event can be followed by its delta instead of re-measured.
  let lastBox: { left: number; top: number } | undefined
  let followLastMotionAt: number | undefined
  let trackedX = 0
  let trackedY = 0

  const getCursor = (): HTMLDivElement => {
    if (!cursor) {
      cursor = document.createElement('div')
      cursor.className = `${CURSOR_CLASS} dsh-hidden`
      document.body.appendChild(cursor)
    }
    return cursor
  }

  const hideCursor = (): void => {
    if (cursor) cursor.classList.add('dsh-hidden')
  }

  const startBlink = (): void => {
    if (blinkTimer !== undefined) return
    blinkTimer = setInterval(() => {
      if (!activeField || !cursor) return
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        cursor.classList.remove('dsh-blink-off')
        return
      }
      if (Date.now() - lastActivityAt < BLINK_MS) return
      cursor.classList.toggle('dsh-blink-off')
    }, BLINK_MS)
  }

  const stopBlink = (): void => {
    if (blinkTimer !== undefined) clearInterval(blinkTimer)
    blinkTimer = undefined
    cursor?.classList.remove('dsh-blink-off')
  }

  const boxOf = (field: CursorField): { left: number; top: number } => {
    const rect = field.getBoundingClientRect()
    return { left: rect.left, top: rect.top }
  }

  const updateCursor = (): void => {
    const field = activeField
    if (field === undefined) return
    lastSignature = signatureOf(field)
    const caret = getCursor()
    if (!field.isConnected || document.activeElement !== field) {
      caret.classList.add('dsh-hidden')
      activeField = undefined
      lastBox = undefined
      fieldResizeObserver?.disconnect()
      stopBlink()
      return
    }
    const position = measurePosition(field)
    if (position === null
      || !Number.isFinite(position.x) || !Number.isFinite(position.y)
      || !Number.isFinite(position.height) || !Number.isFinite(position.width)) {
      caret.classList.add('dsh-hidden')
      return
    }
    caret.style.left = `${position.x}px`
    caret.style.top = `${position.y}px`
    caret.style.height = `${position.height}px`
    caret.style.width = `${position.width}px`
    caret.classList.remove('dsh-hidden')
    if (caret.classList.contains('dsh-jump')) {
      cancelAnimationFrame(jumpFrame)
      // Keep transitions off through the paint that reveals the caret at its new
      // field; motion resumes on the following frame.
      jumpFrame = requestAnimationFrame(() => {
        jumpFrame = 0
        if (cursor === caret) caret.classList.remove('dsh-jump')
      })
    }
    // A fresh measure is absolute, so any carried offset from earlier movement is
    // folded back into it here rather than left to accumulate on top.
    lastBox = boxOf(field)
    trackedX = 0
    trackedY = 0
    caret.style.transform = ''
  }

  /**
   * Carry the caret with a field that moves for a reason no event announces.
   *
   * The caret's offset inside the box only changes when the text does, so a moved
   * box is followed by its delta: one rect read and one composited transform, with
   * no re-measure and none of the mirror layout a measure costs.
   */
  const followTarget = (time: number): void => {
    const field = activeField
    if (field === undefined) {
      followFrame = 0
      lastBox = undefined
      return
    }
    followFrame = 0
    const caret = cursor
    if (caret === undefined || caret.classList.contains('dsh-hidden')) {
      lastBox = undefined
      return
    }
    const box = boxOf(field)
    const previous = lastBox
    lastBox = box
    if (previous === undefined || box.left !== previous.left || box.top !== previous.top) {
      followLastMotionAt = time
    }
    if (followLastMotionAt === undefined) followLastMotionAt = time
    if (time - followLastMotionAt >= FOLLOW_QUIET_MS) return
    followFrame = requestAnimationFrame(followTarget)
    if (previous === undefined) return
    // Accumulated rather than per frame: the tail of an eased movement travels
    // less than a sub-pixel per frame, and dropping those deltas left the caret a
    // few pixels short of where the field came to rest.
    trackedX = Math.round((trackedX + box.left - previous.left) * 10) / 10
    trackedY = Math.round((trackedY + box.top - previous.top) * 10) / 10
    // The text changed too, so the caret's offset inside the box moved with it and
    // has to be measured rather than carried.
    if (signatureOf(field) !== lastSignature) {
      updateCursor()
      return
    }
    if (trackedX === 0 && trackedY === 0) return
    caret.classList.add('dsh-tracking')
    caret.style.transform = `translate3d(${trackedX}px, ${trackedY}px, 0)`
    if (trackingTimer !== undefined) clearTimeout(trackingTimer)
    trackingTimer = setTimeout(() => caret.classList.remove('dsh-tracking'), TRACKING_SETTLE_MS)
  }

  const startFollow = (): void => {
    if (followFrame !== 0) return
    followLastMotionAt = undefined
    followFrame = requestAnimationFrame(followTarget)
  }

  const stopFollow = (): void => {
    if (followFrame !== 0) cancelAnimationFrame(followFrame)
    followFrame = 0
    lastBox = undefined
    followLastMotionAt = undefined
  }

  const queueUpdate = (): void => {
    if (frame === 0) {
      frame = requestAnimationFrame(() => {
        frame = 0
        updateCursor()
      })
    }
  }

  const scheduleUpdate = (): void => {
    queueUpdate()
    // Movement with no event of its own is only visible if something watches for
    // it, and the field is the one thing that moves on its own here.
    startFollow()
    const caret = getCursor()
    lastActivityAt = Date.now()
    caret.classList.remove('dsh-blink-off')
    caret.classList.add('dsh-active')
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => caret.classList.remove('dsh-active'), IDLE_ACTIVE_MS)
  }

  const activateField = (field: CursorField): void => {
    startBlink()
    if (activeField !== field) {
      const caret = getCursor()
      cancelAnimationFrame(jumpFrame)
      jumpFrame = 0
      caret.classList.add('dsh-hidden', 'dsh-jump')
      fieldResizeObserver?.disconnect()
      activeField = field
      lastBox = undefined
      trackedX = 0
      trackedY = 0
      lastSignature = undefined
      fieldResizeObserver?.observe(field)
    }
    // The caret is deliberately not revealed here: updateCursor sets its geometry
    // first, so a stale or fallback-sized caret never flashes at the new field.
    scheduleUpdate()
  }

  const onFocus = (event: FocusEvent): void => {
    const field = fieldOf(event.target)
    if (field === undefined) return
    activateField(field)
  }
  const onBlur = (event: FocusEvent): void => {
    const field = fieldOf(event.target)
    if (field === undefined || activeField !== field) return
    activeField = undefined
    fieldResizeObserver?.disconnect()
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    stopFollow()
    stopBlink()
    hideCursor()
  }
  const onFieldEvent = (event: Event): void => {
    const field = fieldOf(event.target)
    if (field === undefined) return
    activateField(field)
  }
  const onAnyChange = (): void => {
    if (activeField) scheduleUpdate()
  }
  const onScroll = (): void => {
    // A scroll event gives us its own position update. The send animation is
    // eventless and still uses followTarget; scrolling does not need to keep
    // that per-frame layout read alive for another half second.
    if (activeField) queueUpdate()
  }
  const onLayoutTransitionEnd = (event: Event): void => {
    const field = activeField
    if (field === undefined || !(event.target instanceof Element)) return
    // A field whose enclosing layout transitions into place moves and grows without
    // changing its value or selection, so the drift guard cannot notice, and a
    // position-only transition is deliberately invisible to ResizeObserver.
    // Recalibrate whenever the field or one of its ancestors settles.
    if (event.target === field || event.target.contains(field)) scheduleUpdate()
  }

  if (typeof ResizeObserver !== 'undefined') {
    fieldResizeObserver = new ResizeObserver(() => {
      if (activeField) scheduleUpdate()
    })
  }

  document.addEventListener('focus', onFocus, true)
  document.addEventListener('blur', onBlur, true)
  document.addEventListener('input', onFieldEvent, true)
  document.addEventListener('keyup', onFieldEvent, true)
  document.addEventListener('keydown', onFieldEvent, true)
  document.addEventListener('click', onFieldEvent, true)
  document.addEventListener('selectionchange', onAnyChange)
  document.addEventListener('scroll', onScroll, true)
  document.addEventListener('transitionend', onLayoutTransitionEnd, true)
  document.addEventListener('transitioncancel', onLayoutTransitionEnd, true)
  window.addEventListener('resize', onAnyChange)

  // Drift guard: a programmatic value clear (sending a message) fires no input or
  // key event, so poll the signature while a field is active.
  driftTimer = setInterval(() => {
    if (activeField && signatureOf(activeField) !== lastSignature) scheduleUpdate()
    else if (activeField && followFrame === 0 && lastBox !== undefined) {
      const box = boxOf(activeField)
      if (box.left !== lastBox.left || box.top !== lastBox.top) startFollow()
    }
  }, DRIFT_POLL_MS)

  const runtime: SmoothCursorRuntime = {
    dispose: () => {
      document.removeEventListener('focus', onFocus, true)
      document.removeEventListener('blur', onBlur, true)
      document.removeEventListener('input', onFieldEvent, true)
      document.removeEventListener('keyup', onFieldEvent, true)
      document.removeEventListener('keydown', onFieldEvent, true)
      document.removeEventListener('click', onFieldEvent, true)
      document.removeEventListener('selectionchange', onAnyChange)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('transitionend', onLayoutTransitionEnd, true)
      document.removeEventListener('transitioncancel', onLayoutTransitionEnd, true)
      window.removeEventListener('resize', onAnyChange)
      cancelAnimationFrame(frame)
      cancelAnimationFrame(jumpFrame)
      stopFollow()
      fieldResizeObserver?.disconnect()
      fieldResizeObserver = undefined
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      if (trackingTimer !== undefined) clearTimeout(trackingTimer)
      if (driftTimer !== undefined) clearInterval(driftTimer)
      stopBlink()
      cursor?.remove()
      cursor = undefined
      style.remove()
      if (runtimeWindow[RUNTIME_KEY] === runtime) delete runtimeWindow[RUNTIME_KEY]
    },
  }
  runtimeWindow[RUNTIME_KEY] = runtime
  return runtime.dispose
}
