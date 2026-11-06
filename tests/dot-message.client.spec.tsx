import { afterEach, describe, expect, it, vi } from 'vitest'
import { box, createSendScene, flushMutations, visibleFrame } from './helpers/send-scene.ts'
import { createSendFlight } from '../components/smooth-bubble/src/client/sendFlightGeometry.ts'

let scene: ReturnType<typeof createSendScene> | undefined
afterEach(() => {
  scene?.dispose()
  scene = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.body.innerHTML = ''
})

describe('single sent-bubble flight', () => {
  it('animates exactly one opaque box from the input dimensions to the final bubble', async () => {
    scene = createSendScene()
    const { bubble } = await scene.add('echo')
    expect(scene.calls).toHaveLength(1)
    const call = scene.calls[0]!
    expect(call.element.hasAttribute('data-smooth-funnel-visual')).toBe(true)
    expect(call.options).toMatchObject({ duration: 520, easing: 'linear' })
    expect(call.frames[0]).toMatchObject({
      transform: 'translate3d(90px, 710px, 0)',
    })
    expect(call.frames.at(-1)).toMatchObject({
      transform: 'translate3d(710px, 120px, 0)',
    })
    expect(visibleFrame(call.element, call.frames[0]!)).toMatchObject({ width: 680, height: 40 })
    expect(visibleFrame(call.element, call.frames.at(-1)!)).toMatchObject({ width: 60, height: 36 })
    expect(call.frames.every(frame => frame.opacity === undefined && frame.width === undefined && frame.height === undefined)).toBe(true)
    expect((call.element as HTMLElement).style.opacity).toBe('1')
    expect(bubble!.style.visibility).toBe('hidden')
    for (const frame of call.frames) {
      const { width, height, radius } = visibleFrame(call.element, frame)
      expect(radius).toBeLessThanOrEqual(width / 2 + 0.01)
      expect(radius).toBeLessThanOrEqual(height / 2 + 0.01)
    }
  })

  it('lays out long text once without text animations, opacity changes, or wrap measurements', async () => {
    const range = vi.spyOn(document, 'createRange')
    scene = createSendScene()
    const text = '长消息'.repeat(100)
    await scene.add('echo', text, 200, 200)
    expect(scene.calls).toHaveLength(1)
    const label = document.querySelector<HTMLElement>('[data-smooth-funnel-text]')!
    expect(label.textContent).toBe(text)
    expect(label.style.width).toBe('200px')
    expect(label.style.transform).toBe('')
    expect(label.style.opacity).toBe('')
    expect(range).not.toHaveBeenCalled()
  })

  it('does not animate the composer card when the first message moves it', async () => {
    scene = createSendScene()
    scene.send()
    scene.card.getBoundingClientRect = () => box(736, 70, 800, 60)
    await scene.add('echo')
    expect(scene.calls).toHaveLength(1)
    expect(scene.calls.every(call => call.element !== scene!.card)).toBe(true)
    expect(scene.calls[0]!.frames[0]!.transform).toBe('translate3d(90px, 710px, 0)')
  })

  it('changes the destination on the same animation without restarting its clock', async () => {
    scene = createSendScene()
    const echo = await scene.add('echo')
    const call = scene.calls[0]!
    call.animation.currentTime = 260
    const current = createSendFlight(box(680, 90, 710, 40), box(60, 710, 120, 36), 680)(0.5)
    echo.row.remove()
    const durable = await scene.add('user', '你好', 200, 100)
    await vi.waitFor(() => expect(call.setKeyframes).toHaveBeenCalledOnce())
    expect(scene.calls).toHaveLength(1)
    expect(call.cancel).not.toHaveBeenCalled()
    expect(call.animation.currentTime).toBe(260)
    expect(call.setKeyframes).toHaveBeenCalledOnce()
    const continuation = call.frames.find(frame => frame.offset === 0.5)!
    expect(visibleFrame(call.element, continuation).width).toBeCloseTo(current.width, 1)
    expect(visibleFrame(call.element, call.frames.at(-1)!)).toMatchObject({ width: 200, height: 100 })
    expect(durable.bubble!.style.visibility).toBe('hidden')
    expect(document.querySelectorAll('[data-smooth-funnel-visual]')).toHaveLength(1)
  })

  it('keeps an unchanged destination and animation when the echo is acknowledged', async () => {
    scene = createSendScene()
    const echo = await scene.add('echo')
    echo.row.remove()
    await scene.add('user')
    expect(scene.calls).toHaveLength(1)
    expect(scene.calls[0]!.cancel).not.toHaveBeenCalled()
    expect(scene.calls[0]!.setKeyframes).not.toHaveBeenCalled()
  })

  it('batches Host DOM commits into one geometry read without rewriting hidden paint', async () => {
    let nextFrame: FrameRequestCallback | undefined
    const raf = vi.fn((callback: FrameRequestCallback) => { nextFrame = callback; return 1 })
    vi.stubGlobal('requestAnimationFrame', raf)
    scene = createSendScene()
    const echo = await scene.add('echo')
    const measure = vi.spyOn(echo.bubble!, 'getBoundingClientRect')
    const paint = vi.spyOn(echo.bubble!.style, 'setProperty')
    for (let index = 0; index < 4; index++) {
      scene.flow.append(document.createElement('div'))
      await flushMutations()
    }
    expect(measure).not.toHaveBeenCalled()
    expect(raf).toHaveBeenCalledOnce()
    nextFrame!(performance.now())
    expect(measure).toHaveBeenCalledOnce()
    expect(paint).not.toHaveBeenCalled()
    expect(scene.calls).toHaveLength(1)
    expect(scene.calls[0]!.setKeyframes).not.toHaveBeenCalled()
  })

  it('uses browser-computed landing geometry without forcing layout during the flight', async () => {
    let nextFrame!: FrameRequestCallback
    let receive!: IntersectionObserverCallback
    const observe = vi.fn(), unobserve = vi.fn(), disconnect = vi.fn()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { nextFrame = callback; return 1 })
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { receive = callback }
      observe = observe
      unobserve = unobserve
      disconnect = disconnect
    })
    scene = createSendScene()
    const echo = await scene.add('echo')
    const measure = vi.spyOn(echo.bubble!, 'getBoundingClientRect')
    scene.flow.append(document.createElement('div'))
    await flushMutations()
    nextFrame(performance.now())
    expect(observe).toHaveBeenCalledExactlyOnceWith(echo.bubble)
    expect(measure).not.toHaveBeenCalled()
    receive([{ target: echo.bubble, boundingClientRect: box(60, 710, 100, 36) } as IntersectionObserverEntry], {} as IntersectionObserver)
    expect(measure).not.toHaveBeenCalled()
    expect(scene.calls[0]!.setKeyframes).toHaveBeenCalledOnce()
    scene.dispose()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('does not replay when the same row is removed and reinserted', async () => {
    scene = createSendScene()
    const echo = await scene.add('echo')
    scene.flow.append(echo.row)
    await flushMutations()
    expect(scene.calls).toHaveLength(1)
  })

  it('deduplicates a replaced durable row within the same send gesture', async () => {
    scene = createSendScene()
    scene.send()
    const first = await scene.add('user')
    first.row.remove()
    const second = await scene.add('user')
    expect(scene.calls).toHaveLength(1)
    expect(second.bubble!.style.visibility).toBe('hidden')
    scene.finish()
    scene.send()
    await scene.add('user')
    expect(scene.calls).toHaveLength(2)
  })

  it('uses the same animation for steering and keeps attachments in their native row', async () => {
    scene = createSendScene()
    const echo = await scene.add('steering-echo', 'continue')
    echo.row.remove()
    await scene.add('steering', 'continue')
    expect(scene.calls).toHaveLength(1)
    expect(scene.flow.querySelector('[data-message-attachments]')).not.toBeNull()
  })

  it('does not invent a bubble for attachment-only rows', async () => {
    scene = createSendScene()
    await scene.add('echo', '', 60, 36, true)
    expect(scene.calls).toHaveLength(0)
  })

  it('honors reduced motion and restores native bubbles when switched off', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    scene = createSendScene()
    await scene.add('echo')
    expect(scene.calls).toHaveLength(0)
    scene.dispose()
    vi.unstubAllGlobals()
    let active = true
    let changed: (() => void) | undefined
    scene = createSendScene({
      enabled: () => active,
      subscribe: listener => { changed = listener; return () => { changed = undefined } },
    })
    const echo = await scene.add('echo')
    active = false
    changed?.()
    expect(echo.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
    await scene.add('echo', 'off')
    expect(scene.calls).toHaveLength(1)
  })

  it('removes its visual and restores scroll positioning on disposal', async () => {
    scene = createSendScene()
    const echo = await scene.add('echo')
    expect(scene.scroll.style.position).toBe('')
    expect(document.querySelector('[data-smooth-send-layer]')?.parentElement).toBe(document.documentElement)
    expect(scene.scroll.querySelector('[data-smooth-send-layer]')).toBeNull()
    scene.dispose()
    expect(scene.scroll.style.position).toBe('')
    expect(echo.bubble!.style.visibility).toBe('')
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
  })
})
