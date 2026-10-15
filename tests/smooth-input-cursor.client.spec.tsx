import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSmoothInputCursor } from '../src/client/smoothInputCursor.ts'

let dispose: (() => void) | undefined
let frames: FrameRequestCallback[] = []

/** Run the queued rAF callbacks once, the way a browser would for one frame. */
function tick(time = 0): void {
  const queued = frames
  frames = []
  for (const frame of queued) frame(time)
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
    frames.push(callback)
    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => {
    frames[handle - 1] = () => {}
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
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('smooth input cursor', () => {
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
