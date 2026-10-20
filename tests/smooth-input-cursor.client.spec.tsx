import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSmoothInputCursor } from '../src/client/smoothInputCursor.ts'
import * as geometry from '../src/client/smoothCursorGeometry.ts'

let dispose: (() => void) | undefined
let frames: { id: number; callback: FrameRequestCallback }[] = []
let nextFrameId = 0

/** Run the queued rAF callbacks once, the way a browser would for one frame. */
function tick(time = 0): void {
  const queued = frames
  frames = []
  for (const frame of queued) frame.callback(time)
}

function caret(): HTMLElement {
  const element = document.querySelector<HTMLElement>('.dsh-gcursor')
  expect(element).not.toBeNull()
  return element!
}

/** The carried offset, read back out of the composited transform. */
function carriedY(element: HTMLElement): number {
  const match = /translate3d\(\s*[-\d.]+px,\s*([-\d.]+)px/.exec(element.style.transform)
  return match === null ? 0 : Number.parseFloat(match[1]!)
}

function composer(): HTMLTextAreaElement {
  return document.querySelector<HTMLTextAreaElement>('[data-composer-input]')!
}

/** Place the textarea at a fixed box; jsdom has no layout of its own. */
function place(top: number, left = 100): void {
  composer().getBoundingClientRect = () => ({
    top, left, right: left + 400, bottom: top + 28,
    width: 400, height: 28, x: left, y: top, toJSON: () => ({}),
  }) as DOMRect
  document.body.getBoundingClientRect = () => ({
    top: 0, left: 0, right: 800, bottom: 600,
    width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}),
  }) as DOMRect
}

beforeEach(() => {
  // jsdom ships no canvas backend and logs a "Not implemented" error on every
  // getContext call. The metrics module falls back to font-size ratios, so stub
  // the call out rather than let the noise bury a real failure.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++nextFrameId
    frames.push({ id, callback })
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => {
    frames = frames.filter(frame => frame.id !== handle)
  })
  document.body.innerHTML = '<div data-composer-card><textarea data-composer-input></textarea></div>'
  // jsdom resolves no font metrics of its own, and the caret's height comes from
  // them; without real numbers every measured position is NaN and stays hidden.
  const input = document.querySelector<HTMLTextAreaElement>('[data-composer-input]')!
  input.style.cssText = 'font-size:14px;line-height:20px;font-family:sans-serif;padding:0'
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  frames = []
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function rect(left: number, top = 300, width = 400): DOMRect {
  return { left, top, x: left, y: top, width, height: 28, right: left + width, bottom: top + 28, toJSON: () => ({}) } as DOMRect
}

/** WAAPI is deliberately controlled rather than approximated with JS timers. */
function animatedCaret() {
  place(300)
  let x = 100
  const measure = vi.spyOn(geometry, 'measurePosition').mockImplementation((_field, box) => ({
    x, y: box?.top ?? 300, width: 2, height: 20,
  }))
  dispose = installSmoothInputCursor()
  composer().focus()
  tick(0)
  tick(8)
  const ink = caret().querySelector<HTMLElement>('.dsh-gcursor-ink')!
  let visualX = 100
  const visualRead = vi.fn(() => rect(visualX))
  ink.getBoundingClientRect = visualRead
  const cancellations: ReturnType<typeof vi.fn>[] = []
  const animate = vi.fn((_frames: Keyframe[] | PropertyIndexedKeyframes | null, _options?: number | KeyframeAnimationOptions) => {
    const cancel = vi.fn()
    cancellations.push(cancel)
    return { cancel } as unknown as Animation
  })
  ink.animate = animate
  const move = (next: number, visual = visualX): void => {
    x = next
    visualX = visual
    composer().dispatchEvent(new Event('input', { bubbles: true }))
    tick(16)
  }
  return { move, animate, cancellations, measure, visualRead, ink }
}

describe('composited caret motion', () => {
  it('animates only the child transform and retargets from current visual ink', () => {
    const { move, animate, cancellations, visualRead } = animatedCaret()
    move(120)
    expect(animate).toHaveBeenCalledWith([
      { transform: 'translate3d(-20px, 0px, 0)' },
      { transform: 'translate3d(0px, 0px, 0)' },
    ], { duration: 80, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' })
    expect(caret().style.left).toBe('120px')
    move(140, 111.125)
    expect(animate.mock.calls[1]?.[0]).toEqual([
      { transform: 'translate3d(-28.875px, 0px, 0)' },
      { transform: 'translate3d(0px, 0px, 0)' },
    ])
    expect(cancellations[0]).toHaveBeenCalledOnce()
    expect(visualRead.mock.invocationCallOrder[1]).toBeLessThan(cancellations[0]!.mock.invocationCallOrder[0]!)
    expect(document.getElementById('dsh-input-smooth')!.textContent).not.toMatch(/transition:(?:left|top)|will-change:left/)
  })

  it('does not restart for duplicate key/input/selection geometry and carries the field independently', () => {
    const { move, animate, cancellations, visualRead } = animatedCaret()
    move(120)
    for (const event of ['keydown', 'input', 'keyup', 'selectionchange']) {
      composer().dispatchEvent(new Event(event, { bubbles: true }))
      expect(frames).toHaveLength(1)
      tick(24)
    }
    expect(animate).toHaveBeenCalledOnce()
    expect(visualRead).toHaveBeenCalledOnce()
    expect(cancellations[0]).not.toHaveBeenCalled()
    place(300.125, 130.0625)
    tick(32)
    expect(caret().style.transform).toBe('translate3d(30.0625px, 0.125px, 0)')
    expect(animate).toHaveBeenCalledOnce()
    expect(cancellations[0]).not.toHaveBeenCalled()
  })

  it('snaps gracefully when WAAPI is unavailable', () => {
    const { move, ink, animate } = animatedCaret()
    Object.defineProperty(ink, 'animate', { value: undefined, configurable: true })
    move(120)
    expect(caret().style.left).toBe('120px')
    expect(ink.style.transform).toBe('')
    expect(animate).not.toHaveBeenCalled()
    expect(frames).toHaveLength(1)
  })

  it('cancels on click, composition, blur and disposal', () => {
    const { move, animate, cancellations, ink } = animatedCaret()
    move(120)
    composer().click()
    tick(24)
    expect(cancellations[0]).toHaveBeenCalledOnce()
    expect(animate).toHaveBeenCalledOnce()
    move(140)
    composer().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    expect(cancellations[1]).toHaveBeenCalledOnce()
    composer().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    tick(32)
    expect(animate).toHaveBeenCalledTimes(2)
    move(160)
    composer().blur()
    expect(cancellations[2]).toHaveBeenCalledOnce()
    composer().focus()
    tick(40)
    move(180)
    dispose!()
    dispose = undefined
    expect(cancellations[3]).toHaveBeenCalledOnce()
    expect(ink.isConnected).toBe(false)
    expect(frames).toHaveLength(0)
  })

  it('caches the reduced-motion query, subscribes, and snaps on preference changes', () => {
    let listener: ((event: MediaQueryListEvent) => void) | undefined
    const remove = vi.fn()
    const matchMedia = vi.fn(() => ({ matches: false,
      addEventListener: (_type: string, callback: typeof listener) => { listener = callback },
      removeEventListener: remove,
    }))
    vi.stubGlobal('matchMedia', matchMedia)
    const { move, animate, cancellations } = animatedCaret()
    move(120)
    listener!({ matches: true } as MediaQueryListEvent)
    expect(cancellations[0]).toHaveBeenCalledOnce()
    move(140)
    expect(animate).toHaveBeenCalledOnce()
    expect(caret().style.left).toBe('140px')
    expect(matchMedia).toHaveBeenCalledOnce()
    dispose!()
    dispose = undefined
    expect(remove).toHaveBeenCalledWith('change', listener)
  })

  it('shares one frame and one field rect between event measurement and following', () => {
    const { measure } = animatedCaret()
    const read = vi.spyOn(composer(), 'getBoundingClientRect')
    composer().dispatchEvent(new Event('input', { bubbles: true }))
    composer().dispatchEvent(new Event('keyup', { bubbles: true }))
    document.dispatchEvent(new Event('selectionchange'))
    expect(frames).toHaveLength(1)
    read.mockClear()
    measure.mockClear()
    tick(16)
    expect(read).toHaveBeenCalledOnce()
    expect(measure).toHaveBeenCalledOnce()
    expect(measure.mock.calls[0]?.[1]).toBe(read.mock.results[0]?.value)
  })

  it('detects same-length native programmatic values while following', () => {
    const { measure } = animatedCaret()
    composer().value = 'aa'
    tick(16)
    measure.mockClear()
    composer().value = 'bb'
    tick(24)
    expect(measure).toHaveBeenCalledOnce()
  })

  it('detects CE node identity, equal-offset replacement and text mutations without per-frame text traversal', () => {
    document.body.innerHTML = '<div data-composer-input contenteditable="true" tabindex="0"><span>aa</span><span>bb</span></div>'
    const field = document.querySelector<HTMLElement>('[data-composer-input]')!
    field.getBoundingClientRect = () => rect(100)
    const measure = vi.spyOn(geometry, 'measurePosition').mockReturnValue({ x: 100, y: 300, width: 2, height: 20 })
    const textRead = vi.spyOn(field, 'textContent', 'get')
    const selection = window.getSelection()!
    selection.collapse(field.firstChild!.firstChild, 1)
    dispose = installSmoothInputCursor()
    field.focus()
    tick(0)
    measure.mockClear()
    for (const time of [8, 16, 24]) tick(time)
    expect(textRead).not.toHaveBeenCalled()
    expect(measure).not.toHaveBeenCalled()
    selection.collapse(field.lastChild!.firstChild, 1)
    tick(32)
    expect(measure).toHaveBeenCalledOnce()
    measure.mockClear()
    field.lastChild!.replaceChild(document.createTextNode('cc'), field.lastChild!.firstChild!)
    selection.collapse(field.lastChild!.firstChild, 1)
    tick(40)
    expect(measure).toHaveBeenCalledOnce()
    measure.mockClear()
    ;(field.lastChild!.firstChild as Text).data = 'dd'
    tick(48)
    expect(measure).toHaveBeenCalledOnce()
    expect(textRead).not.toHaveBeenCalled()
  })
})

describe('progressive anchor positioning', () => {
  function enableAnchors(): void {
    vi.stubGlobal('CSS', { supports: vi.fn(() => true) })
  }

  it('preserves anchor names and priority, restores on composition, blur and disposal', () => {
    enableAnchors()
    composer().style.setProperty('anchor-name', '--existing, --other', 'important')
    animatedCaret()
    const field = composer()
    const applied = field.style.getPropertyValue('anchor-name')
    expect(applied).toMatch(/^--existing, --other, --dsh-caret-/)
    expect(field.style.getPropertyPriority('anchor-name')).toBe('important')
    expect(caret().parentElement?.className).toBe('dsh-gcursor-carrier')
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    expect(field.style.getPropertyValue('anchor-name')).toBe('--existing, --other')
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    tick(24)
    expect(field.style.getPropertyValue('anchor-name')).toBe(applied)
    field.blur()
    expect(field.style.getPropertyValue('anchor-name')).toBe('--existing, --other')
    field.focus()
    tick(32)
    dispose!()
    dispose = undefined
    expect(field.style.getPropertyValue('anchor-name')).toBe('--existing, --other')
    expect(document.querySelector('.dsh-gcursor-carrier')).toBeNull()
  })

  it('releases anchors on field changes and idle native opt-out, then rebinds', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    enableAnchors()
    animatedCaret()
    const first = composer()
    const second = document.createElement('textarea')
    second.getBoundingClientRect = () => rect(100)
    document.body.appendChild(second)
    second.focus()
    tick(16)
    expect(first.style.getPropertyValue('anchor-name')).toBe('')
    expect(second.style.getPropertyValue('anchor-name')).toMatch(/^--dsh-caret-/)
    tick(517)
    second.setAttribute('data-native-caret', '')
    vi.advanceTimersByTime(300)
    expect(second.style.getPropertyValue('anchor-name')).toBe('')
    second.removeAttribute('data-native-caret')
    vi.advanceTimersByTime(300)
    tick(600)
    expect(second.style.getPropertyValue('anchor-name')).toMatch(/^--dsh-caret-/)
  })

  it('does not overwrite later external anchor edits', () => {
    enableAnchors()
    animatedCaret()
    composer().style.setProperty('anchor-name', '--external', 'important')
    composer().blur()
    expect(composer().style.getPropertyValue('anchor-name')).toBe('--external')
    expect(composer().style.getPropertyPriority('anchor-name')).toBe('important')
  })

  it('writes relative targets without double carrying browser-tracked motion into FLIP', () => {
    enableAnchors()
    const { move, animate, measure, ink } = animatedCaret()
    expect(caret().style.left).toBe('0px')
    expect(caret().style.top).toBe('0px')
    place(345, 230)
    const fieldRead = vi.spyOn(composer(), 'getBoundingClientRect')
    tick(16)
    expect(fieldRead).not.toHaveBeenCalled()
    expect(caret().style.transform).toBe('')
    measure.mockReturnValue({ x: 250, y: 345, width: 2, height: 20 })
    ink.getBoundingClientRect = () => rect(230, 345)
    move(250)
    expect(caret().style.left).toBe('20px')
    expect(caret().style.top).toBe('0px')
    expect(animate.mock.calls[0]?.[0]).toEqual([
      { transform: 'translate3d(-20px, 0px, 0)' },
      { transform: 'translate3d(0px, 0px, 0)' },
    ])
  })
})

describe('smooth input cursor', () => {
  it('activates an already-focused field and handles idle native opt-out and reenable', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    place(300)
    composer().focus()
    dispose = installSmoothInputCursor()
    tick(0)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    tick(501)
    composer().setAttribute('data-native-caret', '')
    vi.advanceTimersByTime(300)
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
    expect(frames).toHaveLength(0)
    composer().removeAttribute('data-native-caret')
    vi.advanceTimersByTime(300)
    tick(600)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
  })

  it('restores hidden same-target geometry after selection and scroll recovery', () => {
    const { measure } = animatedCaret()
    measure.mockReturnValueOnce(null)
    document.dispatchEvent(new Event('selectionchange'))
    tick(16)
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
    document.dispatchEvent(new Event('scroll'))
    tick(24)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
  })

  it('skips unrelated scrolling but remeasures ancestor and nested editor scrolling', () => {
    const { measure } = animatedCaret()
    tick(501)
    measure.mockClear()
    const unrelated = document.createElement('div')
    document.body.appendChild(unrelated)
    unrelated.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(0)
    expect(measure).not.toHaveBeenCalled()
    composer().parentElement!.dispatchEvent(new Event('scroll'))
    tick(510)
    expect(measure).toHaveBeenCalledOnce()
  })
  it('hands the caret to the native editor throughout IME composition', () => {
    place(300)
    dispose = installSmoothInputCursor()
    const field = composer()
    field.value = 'hello'
    field.focus()
    field.setSelectionRange(2, 2)
    tick()

    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(true)
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
    field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }))
    tick()
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
    expect(field.selectionStart).toBe(2)

    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    tick()
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    expect(caret().classList.contains('dsh-jump')).toBe(true)
    expect(field.selectionStart).toBe(2)
  })

  it('cleans up native composition mode on blur and disposal', () => {
    place(300)
    dispose = installSmoothInputCursor()
    const field = composer()
    field.focus()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    field.blur()
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
    field.focus()
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    dispose()
    dispose = undefined
    expect(field.hasAttribute('data-dsh-smooth-composing')).toBe(false)
  })

  it('snaps when clicking within the same field without changing selection', () => {
    place(300)
    dispose = installSmoothInputCursor()
    const field = composer()
    field.value = 'hello'
    field.focus()
    tick()
    tick()
    field.setSelectionRange(0, 0)
    field.click()
    tick()
    expect(caret().classList.contains('dsh-jump')).toBe(true)
    expect(field.selectionStart).toBe(0)
  })

  it('follows a composer that moves without any event', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    // The composer is dropped to the bottom of a new conversation by a transform
    // on its card. That fires no input, key, selection or scroll event, so a
    // caret that only measures itself on events used to stay where the composer
    // used to be and end up stranded in mid-air.
    place(620)
    tick(16)
    expect(caret().style.transform).toBe('translate3d(0px, 320px, 0)')
    place(640)
    tick(32)
    expect(caret().style.transform).toBe('translate3d(0px, 340px, 0)')
    expect(caret().classList.contains('dsh-tracking')).toBe(true)
  })

  it('keeps sub-pixel steps that an eased movement ends on', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    // The last frames of an eased animation each move a fraction of a pixel.
    // Discarding them as noise left the caret a few pixels short of the resting
    // place, so every step has to be accumulated.
    place(300.4)
    tick(16)
    place(300.8)
    tick(32)
    place(301.2)
    tick(48)
    expect(caret().style.transform).toBe('translate3d(0px, 1.2px, 0)')
  })

  it('re-measures instead of carrying when the text changed too', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    // Typing moves the caret inside its box, so a measure has to happen rather
    // than the caret being carried along by the delta.
    composer().value = 'hello'
    place(360)
    tick(16)
    expect(caret().style.transform).toBe('')
  })

  it('stops following once the composer loses focus', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    composer().dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    place(620)
    tick(16)
    expect(caret().style.transform).toBe('')
    expect(caret().classList.contains('dsh-hidden')).toBe(true)
  })

  it('stays glued to the composer across a whole eased drop', () => {
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick()
    expect(caret().classList.contains('dsh-hidden')).toBe(false)
    // Where the caret sits inside its composer is fixed while only the composer
    // moves, so that offset is the invariant the whole drop has to preserve.
    const offsetInComposer = Number.parseFloat(caret().style.top) - 300

    // The real drop is an element.animate() transform on the composer card: it
    // fires no input, key, selection or scroll event, no transitionend, and it
    // changes no size. Every one of the plugin's other signals stays silent, so a
    // caret that only re-measures on events ends up stranded at the pre-drop
    // position — which is the reported "caret stops a third of the way down".
    for (const step of [0, 60, 120, 180, 240, 300, 320, 330]) {
      place(300 + step)
      tick()
      const absolute = Number.parseFloat(caret().style.top) + carriedY(caret())
      expect(absolute).toBeCloseTo(300 + step + offsetInComposer, 1)
    }
  })

  it('stops reading a stationary composer each frame and resumes after an eventless move', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick(0)
    const offset = Number.parseFloat(caret().style.top) + carriedY(caret()) - 300
    tick(501)
    expect(frames).toHaveLength(0)

    document.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(1)
    tick(520)
    expect(frames).toHaveLength(0)

    place(380)
    vi.advanceTimersByTime(300)
    expect(frames.length).toBeGreaterThan(0)
    tick(550)
    expect(Number.parseFloat(caret().style.top) + carriedY(caret()))
      .toBeCloseTo(380 + offset, 1)
    vi.useRealTimers()
  })

  it('blinks at timer intervals and shows the caret immediately on input', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    place(300)
    dispose = installSmoothInputCursor()
    composer().focus()
    composer().dispatchEvent(new FocusEvent('focus', { bubbles: true }))
    tick(0)

    vi.advanceTimersByTime(500)
    expect(caret().classList.contains('dsh-blink-off')).toBe(true)
    vi.advanceTimersByTime(500)
    expect(caret().classList.contains('dsh-blink-off')).toBe(false)
    composer().dispatchEvent(new Event('input', { bubbles: true }))
    expect(caret().classList.contains('dsh-blink-off')).toBe(false)
    vi.useRealTimers()
  })
})
