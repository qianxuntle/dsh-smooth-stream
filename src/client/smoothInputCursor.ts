const STYLE_ID = 'dsh-input-smooth'
const CURSOR_CLASS = 'dsh-gcursor'
const RUNTIME_KEY = '__dshSmoothInputCursorRuntime__'
const CARET_VISUAL_OFFSET_Y_PX = 2

interface SmoothCursorRuntime {
  dispose: () => void
}

type RuntimeWindow = Window & {
  [RUNTIME_KEY]?: SmoothCursorRuntime
}

const CSS = [
  '[data-composer-card] textarea,[data-composer-input][contenteditable=true],[data-question-key] input[type=text]{caret-color:transparent!important}',
  '[data-composer-card] textarea::placeholder,[data-question-key] input[type=text]::placeholder{transition:opacity .2s ease}',
  '[data-composer-card] textarea:focus::placeholder,[data-question-key] input[type=text]:focus::placeholder{opacity:.4}',
  '@keyframes dshCursorBlink{0%,100%{opacity:1}50%{opacity:0}}',
  '.dsh-gcursor{position:fixed;pointer-events:none;width:2px;background:var(--dsw-alias-brand-primary);border-radius:1px;z-index:999;height:1.2em;animation:dshCursorBlink 1s step-end infinite;transition:left .06s linear,top .03s linear;will-change:left,top}',
  // The transition smooths the caret between characters. While it is being
  // carried along by a composer that is moving it would trail that movement by a
  // frame or two, so tracking turns it off and puts the caret back afterwards.
  '.dsh-gcursor.dsh-tracking{transition:none}',
  '.dsh-gcursor.dsh-active{animation:none!important;opacity:1!important}',
  '.dsh-gcursor.dsh-hidden{animation:none!important;opacity:0!important}',
].join('\n')

type CursorTarget = HTMLTextAreaElement | HTMLInputElement | HTMLElement

function targetOf(event: Event): CursorTarget | undefined {
  const target = event.target
  if (target instanceof HTMLTextAreaElement) {
    return target.closest('[data-composer-card]') ? target : undefined
  }
  if (target instanceof HTMLInputElement && (target.type === 'text' || target.type === 'search' || target.type === 'email' || target.type === 'url')) {
    return target.closest('[data-question-key]') ? target : undefined
  }
  if (target instanceof Element) {
    return target.closest<HTMLElement>('[data-composer-input][contenteditable="true"]') ?? undefined
  }
  return undefined
}

/** Restore the locally customised smooth input caret. */
export function installSmoothInputCursor(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}

  const runtimeWindow = window as RuntimeWindow
  if (runtimeWindow[RUNTIME_KEY]) return () => {}

  const style = document.getElementById(STYLE_ID) ?? document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  if (!style.isConnected) document.head.appendChild(style)

  let cursor: HTMLDivElement | undefined
  let activeTarget: CursorTarget | undefined
  let frame = 0
  let followFrame = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let trackingTimer: ReturnType<typeof setTimeout> | undefined
  let driftTimer: ReturnType<typeof setInterval> | undefined
  let lastSignature: string | undefined
  // The target's box the caret is currently drawn against, so a composer that
  // moves without an event can be followed by its delta instead of re-measured.
  let lastBox: { left: number; top: number } | undefined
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

  const contentEditablePosition = (editor: HTMLElement) => {
    const selection = window.getSelection()
    if (!selection?.isCollapsed || selection.rangeCount === 0) return undefined
    const range = selection.getRangeAt(0)
    if (!editor.contains(range.startContainer)) return undefined

    const computed = getComputedStyle(editor)
    const parsedFontSize = Number.parseFloat(computed.fontSize)
    const lineHeight = Number.parseFloat(computed.lineHeight) || parsedFontSize * 1.2
    const cursorHeight = parsedFontSize * 1.05
    const editorRect = editor.getBoundingClientRect()
    const rangeRects = range.getClientRects()
    const rangeRect = rangeRects.length > 0 ? rangeRects[rangeRects.length - 1] : range.getBoundingClientRect()
    const paddingTop = Number.parseFloat(computed.paddingTop) || 0
    const paddingLeft = Number.parseFloat(computed.paddingLeft) || 0
    const x = rangeRect && Number.isFinite(rangeRect.left) && (rangeRect.width > 0 || rangeRect.height > 0)
      ? rangeRect.left
      : editorRect.left + paddingLeft
    const lineTop = rangeRect && Number.isFinite(rangeRect.top) && (rangeRect.width > 0 || rangeRect.height > 0)
      ? rangeRect.top
      : editorRect.top + paddingTop
    const markerHeight = rangeRect?.height || lineHeight
    return {
      x: Math.round(x * 10) / 10,
      y: Math.round((lineTop + (markerHeight - cursorHeight) / 2 + CARET_VISUAL_OFFSET_Y_PX) * 10) / 10,
      height: cursorHeight,
    }
  }

  const calculatePosition = (target: CursorTarget) => {
    if (!(target instanceof HTMLTextAreaElement) && !(target instanceof HTMLInputElement)) {
      return contentEditablePosition(target)
    }
    const rect = target.getBoundingClientRect()
    const computed = getComputedStyle(target)
    const fontSize = computed.fontSize
    const fontFamily = computed.fontFamily
    const parsedFontSize = Number.parseFloat(fontSize)
    const lineHeight = Number.parseFloat(computed.lineHeight) || parsedFontSize * 1.2
    const cursorHeight = parsedFontSize * 1.05
    const paddingTop = Number.parseFloat(computed.paddingTop) || 0
    const paddingLeft = Number.parseFloat(computed.paddingLeft) || 0
    const paddingRight = Number.parseFloat(computed.paddingRight) || 0
    const contentWidth = target.clientWidth - paddingLeft - paddingRight
    const selection = target.selectionStart ?? 0
    const isInput = target instanceof HTMLInputElement

    const mirror = document.createElement('div')
    mirror.style.cssText = `position:absolute;visibility:hidden;${isInput ? 'white-space:pre' : 'white-space:pre-wrap;word-wrap:break-word;overflow:hidden;width:' + contentWidth + 'px'};font:${fontSize} ${fontFamily};line-height:${lineHeight}px;padding:0;border:0;margin:0`
    mirror.textContent = target.value.substring(0, selection)
    const marker = document.createElement('span')
    marker.textContent = '\u200b'
    mirror.appendChild(marker)
    document.body.appendChild(mirror)

    const markerRect = marker.getBoundingClientRect()
    const mirrorRect = mirror.getBoundingClientRect()
    const markerHeight = markerRect.height || lineHeight
    const cursorOffsetY = (markerHeight - cursorHeight) / 2
    const x = rect.left + paddingLeft + markerRect.left - mirrorRect.left - target.scrollLeft
    const y = rect.top + paddingTop + markerRect.top - mirrorRect.top - target.scrollTop
      + cursorOffsetY + CARET_VISUAL_OFFSET_Y_PX
    mirror.remove()
    return {
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      height: cursorHeight,
    }
  }

  const signatureOf = (target: CursorTarget): string => {
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
      return `${target.value.length}:${target.selectionStart ?? 0}`
    }
    const selection = window.getSelection()
    return `${target.textContent?.length ?? 0}:${selection?.anchorOffset ?? 0}:${selection?.focusOffset ?? 0}`
  }

  const boxOf = (target: CursorTarget): { left: number; top: number } => {
    const rect = target.getBoundingClientRect()
    return { left: rect.left, top: rect.top }
  }

  const updateCursor = (): void => {
    if (!activeTarget) return
    lastSignature = signatureOf(activeTarget)
    const caret = getCursor()
    if (!activeTarget.isConnected || document.activeElement !== activeTarget || !activeTarget.matches(':focus')) {
      caret.classList.add('dsh-hidden')
      activeTarget = undefined
      lastBox = undefined
      return
    }
    const position = calculatePosition(activeTarget)
    const scrollPort = activeTarget.closest<HTMLElement>('[data-input-scroll], [data-question-scroll]')
    const clip = scrollPort?.getBoundingClientRect()
    if (
      position === undefined || !Number.isFinite(position.x) || !Number.isFinite(position.y)
      || (clip !== undefined && (
        position.x < clip.left || position.x > clip.right
        || position.y < clip.top || position.y + position.height > clip.bottom
      ))
    ) {
      caret.classList.add('dsh-hidden')
      return
    }
    caret.style.left = `${position.x}px`
    caret.style.top = `${position.y}px`
    caret.style.height = `${position.height}px`
    caret.classList.remove('dsh-hidden')
    // A fresh measure is absolute, so any carried offset from earlier movement
    // is folded back into it here rather than left to accumulate on top.
    lastBox = boxOf(activeTarget)
    trackedX = 0
    trackedY = 0
    caret.style.transform = ''
  }

/**
 * Carry the caret with a composer that moves for a reason no event announces.
 *
 * The caret is a fixed overlay, so it only moves when something measures it.
 * Dropping the composer to the bottom of a new conversation is a transform on
 * the card, which fires no input, key, selection or scroll event — so the caret
 * stayed where the composer used to be and finished the drop stranded in
 * mid-air, hundreds of pixels above its own input box.
 *
 * The caret's offset inside the box only changes when the text does, so a moved
 * box is followed by its delta: one rect read and one composited transform, with
 * no re-measure and none of the mirror layout a measure costs.
 */
const followTarget = (): void => {
    const target = activeTarget
    if (target === undefined) {
      followFrame = 0
      lastBox = undefined
      return
    }
    followFrame = requestAnimationFrame(followTarget)
    const caret = cursor
    if (caret === undefined || caret.classList.contains('dsh-hidden')) {
      lastBox = undefined
      return
    }
    const box = boxOf(target)
    const previous = lastBox
    lastBox = box
    if (previous === undefined) return
    // Accumulated rather than per frame: the tail of an eased movement travels
    // less than a sub-pixel per frame, and dropping those deltas left the caret a
    // few pixels short of where the composer came to rest.
    trackedX = Math.round((trackedX + box.left - previous.left) * 10) / 10
    trackedY = Math.round((trackedY + box.top - previous.top) * 10) / 10
    // The text changed too, so the caret's offset inside the box moved with it and
    // has to be measured rather than carried.
    if (signatureOf(target) !== lastSignature) {
      updateCursor()
      return
    }
    if (trackedX === 0 && trackedY === 0) return
    caret.classList.add('dsh-tracking')
    caret.style.transform = `translate3d(${trackedX}px, ${trackedY}px, 0)`
    if (trackingTimer !== undefined) clearTimeout(trackingTimer)
    trackingTimer = setTimeout(() => caret.classList.remove('dsh-tracking'), 120)
  }

  const startFollow = (): void => {
    if (followFrame !== 0) return
    followFrame = requestAnimationFrame(followTarget)
  }

  const stopFollow = (): void => {
    if (followFrame !== 0) cancelAnimationFrame(followFrame)
    followFrame = 0
    lastBox = undefined
  }

  const scheduleUpdate = (): void => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(updateCursor)
    // Movement with no event of its own is only visible if something is watching
    // for it, and the composer is the one thing that moves on its own here.
    startFollow()
    const caret = getCursor()
    caret.classList.add('dsh-active')
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => caret.classList.remove('dsh-active'), 400)
  }

  const onInput = (event: Event): void => {
    const target = targetOf(event)
    if (!target) return
    activeTarget = target
    scheduleUpdate()
  }
  const onCaretMove = (event: Event): void => {
    const target = targetOf(event)
    if (!target) return
    activeTarget = target
    scheduleUpdate()
  }
  const onFocus = (event: FocusEvent): void => {
    const target = targetOf(event)
    if (!target) return
    activeTarget = target
    getCursor().classList.remove('dsh-hidden')
    scheduleUpdate()
  }
  const onBlur = (event: FocusEvent): void => {
    if (!targetOf(event)) return
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    const caret = getCursor()
    caret.classList.remove('dsh-active')
    caret.classList.add('dsh-hidden')
    activeTarget = undefined
    stopFollow()
  }
  const onViewportMove = (): void => {
    if (activeTarget) scheduleUpdate()
  }
  const onSelectionChange = (): void => {
    if (activeTarget) scheduleUpdate()
  }

  document.addEventListener('input', onInput, true)
  document.addEventListener('keyup', onCaretMove, true)
  document.addEventListener('keydown', onCaretMove, true)
  document.addEventListener('click', onCaretMove, true)
  document.addEventListener('focus', onFocus, true)
  document.addEventListener('blur', onBlur, true)
  document.addEventListener('scroll', onViewportMove, true)
  document.addEventListener('selectionchange', onSelectionChange)
  window.addEventListener('resize', onViewportMove)
  // Drift guard: a programmatic value clear (e.g. after sending a message)
  // fires no input/key event; poll the caret signature while a textarea is
  // active and reposition when it changed without an event.
  driftTimer = setInterval(() => {
    if (activeTarget && signatureOf(activeTarget) !== lastSignature) scheduleUpdate()
  }, 300)

  const runtime: SmoothCursorRuntime = {
    dispose: () => {
      document.removeEventListener('input', onInput, true)
      document.removeEventListener('keyup', onCaretMove, true)
      document.removeEventListener('keydown', onCaretMove, true)
      document.removeEventListener('click', onCaretMove, true)
      document.removeEventListener('focus', onFocus, true)
      document.removeEventListener('blur', onBlur, true)
      document.removeEventListener('scroll', onViewportMove, true)
      document.removeEventListener('selectionchange', onSelectionChange)
      window.removeEventListener('resize', onViewportMove)
      cancelAnimationFrame(frame)
      stopFollow()
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      if (trackingTimer !== undefined) clearTimeout(trackingTimer)
      if (driftTimer !== undefined) clearInterval(driftTimer)
      cursor?.remove()
      style.remove()
      if (runtimeWindow[RUNTIME_KEY] === runtime) delete runtimeWindow[RUNTIME_KEY]
    },
  }
  runtimeWindow[RUNTIME_KEY] = runtime
  return runtime.dispose
}
