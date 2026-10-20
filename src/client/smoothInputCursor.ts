import { INPUT_SELECTOR, fieldOf, isSupportedField, type CursorField } from './smoothCursorFields.ts'
import { measurePosition } from './smoothCursorGeometry.ts'

// The outer overlay carries eventless field motion. Only its child ink tweens:
// WAAPI samples that transform on the compositor, independently of the JS clock.
const STYLE_ID = 'dsh-input-smooth'
const CURSOR_CLASS = 'dsh-gcursor'
let anchorSequence = 0
const RUNTIME_KEY = '__dshSmoothInputCursorRuntime__'
const FOLLOW_QUIET_MS = 500
const BLINK_MS = 500
interface SmoothCursorRuntime { dispose: () => void }
type RuntimeWindow = Window & { [RUNTIME_KEY]?: SmoothCursorRuntime }
const CSS = [
  `${INPUT_SELECTOR}{caret-color:transparent!important}`,
  `${INPUT_SELECTOR.split(',').map(selector => `${selector}[data-dsh-smooth-composing]`).join(',')}{caret-color:auto!important}`,
  '[data-composer-card] textarea::placeholder,[data-question-key] input[type=text]::placeholder{transition:opacity .2s ease}',
  '[data-composer-card] textarea:focus::placeholder,[data-question-key] input[type=text]:focus::placeholder{opacity:.4}',
  `.${CURSOR_CLASS}{position:fixed;pointer-events:none;width:2px;height:1.2em;z-index:2147483647;will-change:transform}`,
  `.${CURSOR_CLASS}-ink{display:block;width:100%;height:100%;background:var(--dsw-alias-brand-primary,#4f6ef7);border-radius:1px;will-change:transform}`,
  `.${CURSOR_CLASS}.dsh-blink-off{opacity:0}`,
  `.${CURSOR_CLASS}.dsh-active{opacity:1!important}`,
  `.${CURSOR_CLASS}.dsh-hidden{opacity:0!important}`,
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
  let ink: HTMLDivElement | undefined
  let animation: Animation | undefined
  let activeField: CursorField | undefined
  let composingField: CursorField | undefined
  let frame = 0
  let dirty = false
  let snap = true
  let following = false
  let lastMotionAt: number | undefined
  let lastBox: DOMRect | undefined
  let measuredBox: DOMRect | undefined
  let target: { x: number; y: number; width: number; height: number } | undefined
  let snapshot: unknown[] = []
  let revision = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let blinkTimer: ReturnType<typeof setInterval> | undefined
  let lastActivityAt = 0
  let fieldResizeObserver: ResizeObserver | undefined
  const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)')
  let reducedMotion = motionQuery?.matches ?? false
  const cancelTween = (): void => { animation?.cancel(); animation = undefined }
  const mutations = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(records => {
    if (records.length) { revision++; scheduleUpdate() }
  })
  const getCursor = (): HTMLDivElement => {
    if (!cursor) {
      cursor = document.createElement('div')
      cursor.className = `${CURSOR_CLASS} dsh-hidden`
      ink = document.createElement('div')
      ink.className = `${CURSOR_CLASS}-ink`
      cursor.appendChild(ink)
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
  const stopBlink = (): void => {
    if (blinkTimer !== undefined) clearInterval(blinkTimer)
    blinkTimer = undefined
    cursor?.classList.remove('dsh-blink-off')
  }
  const stop = (): void => {
    cancelAnimationFrame(frame)
    frame = 0
    following = false
    lastMotionAt = undefined
    fieldResizeObserver?.disconnect()
    mutations?.disconnect()
    cancelTween()
    releaseAnchor()
    stopBlink()
    cursor?.classList.add('dsh-hidden')
  }
  const updateCursor = (field: CursorField, box: DOMRect): void => {
    const caret = getCursor()
    const position = measurePosition(field, box)
    if (!position || ![position.x, position.y, position.height, position.width].every(Number.isFinite)) {
      cancelTween()
      caret.classList.add('dsh-hidden')
      return
    }
    const carryX = measuredBox ? box.left - measuredBox.left : 0
    const carryY = measuredBox ? box.top - measuredBox.top : 0
    const same = target && Math.abs(target.x + carryX - position.x) < 0.05
      && Math.abs(target.y + carryY - position.y) < 0.05
      && target.width === position.width && target.height === position.height
    if (same && !snap && !caret.classList.contains('dsh-hidden')) {
      // Fold a freshly measured field carry without restarting the local tween.
      if (carryX || carryY) {
        caret.style.left = `${position.x - (anchorSupported ? box.left : 0)}px`
        caret.style.top = `${position.y - (anchorSupported ? box.top : 0)}px`
        caret.style.transform = ''
        target = position
        measuredBox = box
      }
      return
    }
    // Read the *currently rendered* ink before cancelling or changing the outer
    // target. Retargeting an in-flight tween must never return to its old start.
    const visual = !snap && !reducedMotion && target && !caret.classList.contains('dsh-hidden')
      ? ink?.getBoundingClientRect() : undefined
    cancelTween()
    caret.style.left = `${position.x - (anchorSupported ? box.left : 0)}px`
    caret.style.top = `${position.y - (anchorSupported ? box.top : 0)}px`
    caret.style.height = `${position.height}px`
    caret.style.width = `${position.width}px`
    caret.style.transform = ''
    target = position
    measuredBox = box
    caret.classList.remove('dsh-hidden')
    if (visual && ink?.animate) {
      const dx = visual.left + (!anchorSupported && lastBox ? box.left - lastBox.left : 0) - position.x
      const dy = visual.top + (!anchorSupported && lastBox ? box.top - lastBox.top : 0) - position.y
      if (dx || dy) animation = ink.animate([
        { transform: `translate3d(${dx}px, ${dy}px, 0)` },
        { transform: 'translate3d(0px, 0px, 0)' },
      ], { duration: 80, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' })
    }
    snap = false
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
    // One shared rect read for both measurement and carry, including resize and
    // typing arriving in the same browser frame.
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
    if (following && time - lastMotionAt < FOLLOW_QUIET_MS) frame = requestAnimationFrame(runFrame)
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
    const caret = getCursor()
    lastActivityAt = Date.now()
    caret.classList.remove('dsh-blink-off')
    caret.classList.add('dsh-active')
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => caret.classList.remove('dsh-active'), 400)
  }
  const activateField = (field: CursorField): void => {
    if (activeField !== field) {
      stop()
      activeField = field
      lastBox = measuredBox = undefined
      target = undefined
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
    if (blinkTimer === undefined) blinkTimer = setInterval(() => {
      if (!activeField || !cursor || reducedMotion || Date.now() - lastActivityAt < BLINK_MS) return
      cursor.classList.toggle('dsh-blink-off')
    }, BLINK_MS)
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
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    stop()
  }
  const onFieldEvent = (event: Event): void => {
    const field = fieldOf(event.target)
    if (!field) return
    if (event.type === 'click') {
      snap = true
      cancelTween()
      getCursor().classList.add('dsh-jump')
      delete getCursor().dataset.clearJump
    }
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
    if (reducedMotion) { cancelTween(); cursor?.classList.remove('dsh-blink-off') }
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
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      clearInterval(driftTimer)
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
