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
  '[data-composer-card] textarea,[data-question-key] input[type=text]{caret-color:transparent!important}',
  '[data-composer-card] textarea::placeholder,[data-question-key] input[type=text]::placeholder{transition:opacity .2s ease}',
  '[data-composer-card] textarea:focus::placeholder,[data-question-key] input[type=text]:focus::placeholder{opacity:.4}',
  '@keyframes dshCursorBlink{0%,100%{opacity:1}50%{opacity:0}}',
  '.dsh-gcursor{position:fixed;pointer-events:none;width:2px;background:var(--dsw-alias-brand-primary);border-radius:1px;z-index:999;height:1.2em;animation:dshCursorBlink 1s step-end infinite;transition:left .06s linear,top .03s linear;will-change:left,top}',
  '.dsh-gcursor.dsh-active{animation:none!important;opacity:1!important}',
  '.dsh-gcursor.dsh-hidden{animation:none!important;opacity:0!important}',
].join('\n')

function textareaOf(event: Event): HTMLTextAreaElement | HTMLInputElement | undefined {
  const target = event.target
  if (target instanceof HTMLTextAreaElement) {
    return target.closest('[data-composer-card]') ? target : undefined
  }
  if (target instanceof HTMLInputElement && (target.type === 'text' || target.type === 'search' || target.type === 'email' || target.type === 'url')) {
    return target.closest('[data-question-key]') ? target : undefined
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
  let activeTextarea: HTMLTextAreaElement | HTMLInputElement | undefined
  let frame = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let driftTimer: ReturnType<typeof setInterval> | undefined
  let lastSignature: string | undefined

  const getCursor = (): HTMLDivElement => {
    if (!cursor) {
      cursor = document.createElement('div')
      cursor.className = `${CURSOR_CLASS} dsh-hidden`
      document.body.appendChild(cursor)
    }
    return cursor
  }

  const calculatePosition = (textarea: HTMLTextAreaElement | HTMLInputElement) => {
    const rect = textarea.getBoundingClientRect()
    const computed = getComputedStyle(textarea)
    const fontSize = computed.fontSize
    const fontFamily = computed.fontFamily
    const parsedFontSize = Number.parseFloat(fontSize)
    const lineHeight = Number.parseFloat(computed.lineHeight) || parsedFontSize * 1.2
    const cursorHeight = parsedFontSize * 1.05
    const paddingTop = Number.parseFloat(computed.paddingTop) || 0
    const paddingLeft = Number.parseFloat(computed.paddingLeft) || 0
    const paddingRight = Number.parseFloat(computed.paddingRight) || 0
    const contentWidth = textarea.clientWidth - paddingLeft - paddingRight
    const selection = textarea.selectionStart ?? 0
    const isInput = textarea instanceof HTMLInputElement

    const mirror = document.createElement('div')
    mirror.style.cssText = `position:absolute;visibility:hidden;${isInput ? 'white-space:pre' : 'white-space:pre-wrap;word-wrap:break-word;overflow:hidden;width:' + contentWidth + 'px'};font:${fontSize} ${fontFamily};line-height:${lineHeight}px;padding:0;border:0;margin:0`
    mirror.textContent = textarea.value.substring(0, selection)
    const marker = document.createElement('span')
    marker.textContent = '\u200b'
    mirror.appendChild(marker)
    document.body.appendChild(mirror)

    const markerRect = marker.getBoundingClientRect()
    const mirrorRect = mirror.getBoundingClientRect()
    const markerHeight = markerRect.height || lineHeight
    const cursorOffsetY = (markerHeight - cursorHeight) / 2
    const x = rect.left + paddingLeft + markerRect.left - mirrorRect.left - textarea.scrollLeft
    const y = rect.top + paddingTop + markerRect.top - mirrorRect.top - textarea.scrollTop
      + cursorOffsetY + CARET_VISUAL_OFFSET_Y_PX
    mirror.remove()
    return {
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      height: cursorHeight,
    }
  }

  const signatureOf = (textarea: HTMLTextAreaElement | HTMLInputElement): string =>
    `${textarea.value.length}:${textarea.selectionStart ?? 0}`

  const updateCursor = (): void => {
    if (!activeTextarea) return
    lastSignature = signatureOf(activeTextarea)
    const caret = getCursor()
    if (!activeTextarea.isConnected || document.activeElement !== activeTextarea || !activeTextarea.matches(':focus')) {
      caret.classList.add('dsh-hidden')
      activeTextarea = undefined
      return
    }
    const position = calculatePosition(activeTextarea)
    const scrollPort = activeTextarea.closest<HTMLElement>('[data-input-scroll], [data-question-scroll]')
    const clip = scrollPort?.getBoundingClientRect()
    if (
      !Number.isFinite(position.x) || !Number.isFinite(position.y)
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
  }

  const scheduleUpdate = (): void => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(updateCursor)
    const caret = getCursor()
    caret.classList.add('dsh-active')
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => caret.classList.remove('dsh-active'), 400)
  }

  const onInput = (event: Event): void => {
    const textarea = textareaOf(event)
    if (!textarea) return
    activeTextarea = textarea
    scheduleUpdate()
  }
  const onCaretMove = (event: Event): void => {
    const textarea = textareaOf(event)
    if (!textarea) return
    activeTextarea = textarea
    scheduleUpdate()
  }
  const onFocus = (event: FocusEvent): void => {
    const textarea = textareaOf(event)
    if (!textarea) return
    activeTextarea = textarea
    getCursor().classList.remove('dsh-hidden')
    scheduleUpdate()
  }
  const onBlur = (event: FocusEvent): void => {
    if (!textareaOf(event)) return
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    const caret = getCursor()
    caret.classList.remove('dsh-active')
    caret.classList.add('dsh-hidden')
    activeTextarea = undefined
  }
  const onViewportMove = (): void => {
    if (activeTextarea) scheduleUpdate()
  }
  const onSelectionChange = (): void => {
    if (activeTextarea) scheduleUpdate()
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
    if (activeTextarea && signatureOf(activeTextarea) !== lastSignature) scheduleUpdate()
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
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      if (driftTimer !== undefined) clearInterval(driftTimer)
      cursor?.remove()
      style.remove()
      if (runtimeWindow[RUNTIME_KEY] === runtime) delete runtimeWindow[RUNTIME_KEY]
    },
  }
  runtimeWindow[RUNTIME_KEY] = runtime
  return runtime.dispose
}
