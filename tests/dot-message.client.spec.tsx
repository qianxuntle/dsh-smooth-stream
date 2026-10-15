import { afterEach, describe, expect, it, vi } from 'vitest'
import { installSmoothMessageSend } from '../src/client/smoothMessageSend.ts'

type Frame = { left?: string; top?: string; width?: string; height?: string; borderRadius?: string;
  clipPath?: string;
  opacity?: number; offset?: number; easing?: string; transform?: string }
interface Call { element: Element; options?: KeyframeAnimationOptions; frames: Frame[]; animation: Animation }
const calls: Call[] = []
const originalAnimate = Element.prototype.animate
let cancellations = 0
let dispose: (() => void) | undefined

function box(width: number, left = 0, top = 100, height = 36): DOMRect {
  return { width, height, left, right: left + width, top, bottom: top + height,
    x: left, y: top, toJSON: () => ({}) } as DOMRect
}

function scene(): {
  flow: HTMLElement
  add(kind: 'echo' | 'user' | 'steering-echo' | 'steering', text?: string,
    attachmentOnly?: boolean, bubbleWidth?: number, bubbleHeight?: number): Promise<HTMLElement>
} {
  document.body.innerHTML = '<div data-conversation-scroll><div data-chat-flow></div></div><div data-composer-card><textarea data-composer-input></textarea></div>'
  document.querySelector<HTMLElement>('[data-composer-card]')!.getBoundingClientRect = () => box(736, 70, 300, 60)
  const flow = document.querySelector<HTMLElement>('[data-chat-flow]')!
  flow.getBoundingClientRect = () => box(700, 70, 100)
  Element.prototype.animate = function (frames, options): Animation {
    const animation = {
      currentTime: 0,
      cancel() { cancellations += 1 },
      addEventListener() {},
    } as unknown as Animation
    calls.push({ element: this, options: options as KeyframeAnimationOptions,
      frames: frames as Frame[], animation })
    return animation
  }
  dispose = installSmoothMessageSend()
  return {
    flow,
    async add(kind, text = '你好', attachmentOnly = false, bubbleWidth = 60, bubbleHeight = 36) {
      const row = document.createElement('div')
      if (kind === 'echo' || kind === 'steering-echo') {
        row.setAttribute('data-submission-echo', '')
        if (kind === 'steering-echo') row.setAttribute('data-pending-steering', '')
      } else row.setAttribute('data-chat-flow-kind', kind)
      row.innerHTML = `<div data-slot="conversation.chat.node"><div class="host_userRow"><div class="host_userStack"><div data-message-attachments>photo.png</div>${attachmentOnly ? '' : `<div class="host_bubble">${text}</div>`}</div><button>Copy</button></div></div>`
      row.getBoundingClientRect = () => box(700, 70, 120)
      const bubble = row.querySelector<HTMLElement>('.host_bubble')
      if (bubble !== null) {
        bubble.style.borderTopLeftRadius = '20px'
        bubble.getBoundingClientRect = () =>
          box(bubbleWidth, 770 - bubbleWidth, 120, bubbleHeight)
      }
      flow.appendChild(row)
      await new Promise(resolve => setTimeout(resolve, 0))
      return row
    },
  }
}

function visual(): HTMLElement {
  return document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
}

function visualFrames(): Frame[] {
  return calls.find(call => call.element === visual())?.frames ?? []
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  Element.prototype.animate = originalAnimate
  calls.length = 0
  cancellations = 0
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('native sent-bubble flight', () => {
  it('positions the conversation flow before the first send and restores it on disposal', () => {
    const rig = scene()
    expect(rig.flow.style.position).toBe('relative')
    dispose?.()
    dispose = undefined
    expect(rig.flow.style.position).toBe('')
  })

  it('drops the first centered composer into its bottom slot, then leaves later sends alone', async () => {
    let frame: FrameRequestCallback | undefined
    let requested = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frame = callback
      return ++requested
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const rig = scene()
    const card = document.querySelector<HTMLElement>('[data-composer-card]')!
    const input = document.querySelector<HTMLTextAreaElement>('[data-composer-input]')!
    let top = 300
    card.getBoundingClientRect = () => box(736, 70, top, 60)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    top = 650
    frame?.(performance.now())
    const drop = calls.find(call => call.element === card)
    expect(drop?.frames[0]?.transform).toBe('translate3d(0px, -350px, 0)')
    expect(drop?.frames[1]?.transform).toBe('translate3d(0, 0, 0)')
    await rig.add('user')
    const afterRow = requested
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(requested).toBe(afterRow)
  })

  it('starts the composer drop from Send, not an accessory button', () => {
    let frame: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1 })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    scene()
    const card = document.querySelector<HTMLElement>('[data-composer-card]')!
    const accessory = document.createElement('button')
    accessory.setAttribute('aria-label', '添加文件或调用指令')
    const send = document.createElement('button')
    send.setAttribute('aria-label', 'Send message')
    card.append(accessory, send)
    let top = 300
    card.getBoundingClientRect = () => box(736, 70, top, 60)
    accessory.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(frame).toBeUndefined()
    send.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    top = 650
    frame?.(performance.now())
    expect(calls.find(call => call.element === card)?.frames[0]?.transform)
      .toBe('translate3d(0px, -350px, 0)')
  })

  it('moves one painted box along the demo arc with text inside that same box', async () => {
    const rig = scene()
    const echo = await rig.add('echo')
    const bubble = echo.querySelector<HTMLElement>('.host_bubble')!
    const ghost = visual()
    const label = ghost.querySelector<HTMLElement>('[data-smooth-funnel-label]')!
    const text = label.querySelector<HTMLElement>('[data-smooth-funnel-text]')!
    expect(calls.map(call => call.element)).toEqual([ghost, bubble])
    expect(label.parentElement).toBe(ghost)
    expect(text.textContent).toBe('你好')
    expect(ghost.style.padding).toBe('0px')
    expect(ghost.style.backgroundColor).toBe('')
    expect(ghost.style.color).toBe('')
    const frames = visualFrames()
    expect(frames).toHaveLength(65)
    expect(frames[0]).toMatchObject({ left: '0px', top: '200px', width: '736px', height: '60px' })
    expect(frames.at(-1)).toMatchObject({ left: '640px', top: '20px', width: '60px', height: '36px' })
    expect(frames.at(-1)?.borderRadius).toBe('18px')
    expect(frames.every(frame => frame.easing === undefined)).toBe(true)
    // Opaque for the whole flight, then a dissolve across the same window in
    // which the bubble appears: a hard cut on the final frame only reads as
    // seamless when the capsule lands pixel-identical, which it cannot guarantee.
    const beforeReveal = frames.filter(frame => (frame.offset ?? 0) <= 0.86)
    expect(beforeReveal).toHaveLength(56)
    expect(beforeReveal.every(frame => frame.opacity === 1)).toBe(true)
    expect(frames.at(-1)?.opacity).toBe(0)
    expect(frames.every(frame => frame.clipPath === undefined && frame.transform === undefined)).toBe(true)
    expect(calls[0]?.options).toMatchObject({ duration: 520, easing: 'linear' })
    expect(calls[1]?.frames).toMatchObject([{ opacity: 0, offset: 0 },
      { opacity: 0, offset: 0.86 }, { opacity: 1, offset: 1 }])
  })

  it('keeps the same sampled curve without waypoint braking', async () => {
    const rig = scene()
    await rig.add('echo')
    const frames = visualFrames()
    expect(frames).toHaveLength(65)
    expect(frames.map(frame => frame.offset)).toEqual(
      Array.from({ length: 65 }, (_, index) => index / 64))
    const half = frames[32]!
    // The inward arc lingers near the composer vertically before rising.
    expect(Number.parseFloat(half.top!)).toBeGreaterThan((200 + 20) / 2)
    const widths = frames.map(frame => Number.parseFloat(frame.width!))
    expect(widths[0]).toBe(736)
    expect(widths.at(-1)).toBe(60)
    expect(widths[32]).not.toBeCloseTo((736 + 60) / 2, 0)
  })

  it('keeps every painted corner circular while the capsule gets shorter', async () => {
    const rig = scene()
    document.querySelector<HTMLElement>('[data-composer-card]')!.style.borderTopLeftRadius = '28px'
    await rig.add('echo')
    const frames = visualFrames()
    expect(frames.some(frame => Number.parseFloat(frame.height!) < 48)).toBe(true)
    for (const frame of frames) {
      const radius = Number.parseFloat(frame.borderRadius!)
      expect(radius).toBeLessThanOrEqual(24)
      expect(radius).toBeLessThanOrEqual(Number.parseFloat(frame.width!) / 2 + 0.01)
      expect(radius).toBeLessThanOrEqual(Number.parseFloat(frame.height!) / 2 + 0.01)
    }
  })

  it('starts long text at composer width and lands at bubble width without translating it', async () => {
    // JSDOM has no line geometry. Supply line counts so this checks the wrap
    // transition that Chromium uses during a real long-message flight.
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      let selected: HTMLElement | undefined
      return {
        selectNodeContents(node: HTMLElement) { selected = node },
        getClientRects() {
          const width = Number.parseFloat(selected?.style.width ?? '1')
          return Array.from({ length: Math.ceil(3000 / width) }, () => ({ height: 16 }))
        },
        detach() {},
      } as unknown as Range
    })
    let nextFrame: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      nextFrame = callback; return 1
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const rig = scene()
    const message = '很长的消息'.repeat(60)
    const echo = await rig.add('echo', message, false, 200, 200)
    const text = visual().querySelector<HTMLElement>('[data-smooth-funnel-text]')!
    expect(text.textContent).toBe(message)
    expect(text.style.width).toBe('736px')
    expect(text.style.transform).toBe('')
    expect(text.style.whiteSpace).toBe(getComputedStyle(echo.querySelector('.host_bubble')!).whiteSpace)
    const startedAt = performance.now()
    for (let index = 0; index <= 26; index += 1) nextFrame?.(startedAt + index * 20)
    expect(text.style.width).toBe('200px')
    expect(visualFrames().at(-1)).toMatchObject({ width: '200px', height: '200px' })
  })

  it('does not skip the flight when a long Host task blocks one frame', async () => {
    let nextFrame: FrameRequestCallback | undefined
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      nextFrame = callback; return 1
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const rig = scene()
    await rig.add('echo')
    const now = performance.now()
    nextFrame?.(now)
    nextFrame?.(now + 250)
    expect(calls[0]!.animation.currentTime).toBe(20)
    expect(visual()).not.toBeNull()
  })

  it('skips range-based wrap measurement when the native bubble is one line', async () => {
    const measure = vi.spyOn(document, 'createRange')
    const rig = scene()
    await rig.add('echo', '性能测试：请只回复完成', false, 200, 18)
    const ghost = visual()
    const label = ghost.querySelector<HTMLElement>('[data-smooth-funnel-label]')!
    const boxFrames = calls.find(call => call.element === ghost)?.frames ?? []
    const textFrames = calls.find(call => call.element === label)?.frames ?? []
    expect(boxFrames[0]?.transform).toContain('translate3d(')
    expect(boxFrames[0]?.transform).toContain('translate3d(-500px, 180px, 0)')
    expect(boxFrames[0]?.left).toBeUndefined()
    expect(boxFrames[0]?.width).toBeUndefined()
    expect(textFrames[0]?.transform).toContain('scale(')
    expect(label.style.transformOrigin).toBe('top left')
    expect(ghost.style.willChange).toBe('transform, opacity')
    expect(measure).not.toHaveBeenCalled()
  })

  it('keeps the composer origin when a one-line echo is replaced before its first painted frame', async () => {
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const rig = scene()
    const echo = await rig.add('echo', '动画录制测试', false, 200, 18)
    const ghost = visual()
    echo.remove()
    await rig.add('user', '动画录制测试', false, 200, 18)
    expect(visual()).toBe(ghost)
    const retargetFrames = calls.filter(call => call.element === ghost).at(-1)?.frames ?? []
    expect(retargetFrames[0]?.transform).toContain('translate3d(-500px, 180px, 0)')
  })

  it('retargets the same capsule from its actual visible box when the durable row arrives', async () => {
    const rig = scene()
    const echo = await rig.add('echo', '重新定位的消息')
    const ghost = visual()
    ghost.getBoundingClientRect = () => box(500, 200, 180, 55)
    calls[0]!.animation.currentTime = 260
    echo.remove()
    await rig.add('user', '重新定位的消息')
    expect(visual()).toBe(ghost)
    expect(calls).toHaveLength(4)
    expect(calls[2]?.frames[0]).toMatchObject({ left: '130px', top: '80px', width: '500px', height: '55px' })
    // The visible box is behind the mock clock's halfway point. Retarget from
    // what was actually painted, so the native bubble cannot appear too early.
    expect(Number(calls[2]?.options?.duration)).toBeGreaterThan(260)
    expect(Number(calls[2]?.options?.duration)).toBeLessThan(520)
    expect(calls[3]?.frames.find(frame => frame.opacity === 0 && frame.offset !== 0)?.offset)
      .toBeGreaterThan(0.72)
    expect(ghost.querySelector('[data-smooth-funnel-text]')?.textContent).toBe('重新定位的消息')
  })

  it('keeps the visual in the scrolling flow for an existing conversation', async () => {
    const rig = scene()
    document.querySelector<HTMLElement>('[data-composer-card]')!.getBoundingClientRect = () => box(736, 70, 210, 60)
    await rig.add('user', '较早的消息')
    const echo = await rig.add('echo', '新的消息')
    expect(visual().parentElement).toBe(rig.flow)
    expect(visual().querySelector('[data-smooth-funnel-label]')).not.toBeNull()
    expect(rig.flow.style.position).toBe('relative')
    expect(visualFrames()[0]).toMatchObject({ left: '0px', top: '110px', width: '736px' })
    visual().getBoundingClientRect = () => box(500, 200, 180, 55)
    echo.remove()
    await rig.add('user', '新的消息')
    expect(document.querySelectorAll('[data-smooth-funnel-visual]')).toHaveLength(1)
  })

  it('holds a wide target near its width while still narrowing a short target', async () => {
    const wide = scene()
    await wide.add('echo', '很长的消息'.repeat(40), false, 640)
    expect(Number.parseFloat(visualFrames().at(-2)!.width!)).toBeGreaterThan(640 * 0.95)
    dispose?.()
    dispose = undefined
    calls.length = 0
    const short = scene()
    await short.add('echo', '好的')
    expect(visualFrames().at(-1)?.width).toBe('60px')
    expect(Number.parseFloat(visualFrames().at(-1)!.width!)).toBeLessThan(736 * 0.5)
  })

  it('keeps a long message at its bubble width while the capsule flies up the column', async () => {
    // The shape a real send has and the demo's short hop does not: the composer
    // sits at the bottom of the column and a tall bubble lands far above it, so
    // the chord is mostly vertical. The arc's handles then point past the
    // bubble's left edge, and since the visible width is (right edge - that
    // edge), the capsule used to collapse to 281px against a 477px bubble and
    // squeeze the whole message for the rest of the flight.
    const rig = scene()
    document.querySelector<HTMLElement>('[data-composer-card]')!.getBoundingClientRect =
      () => box(736, 70, 700, 98)
    await rig.add('echo', '很长的消息'.repeat(60), false, 477.36, 570)
    const widths = visualFrames().map(frame => Number.parseFloat(frame.width!))
    expect(widths[0]).toBeCloseTo(736, 6)
    expect(widths.at(-1)).toBeCloseTo(477.36, 6)
    // The bubble is already painted at 477.36 while the capsule is in the air, so
    // no frame of the flight may be narrower than it.
    expect(Math.min(...widths)).toBeCloseTo(477.36, 6)
    expect(widths.every((width, index) => index === 0 || width <= widths[index - 1]! + 0.01))
      .toBe(true)
  })

  it('grows the capsule back into a durable bubble wider than the one it carries', async () => {
    // The echo row and the durable row need not agree on width. A resumed flight
    // inherits the capsule's visible width, and using that as the ceiling left it
    // unable to reach a wider durable bubble: it landed 157px short and the real
    // bubble then jumped open under it.
    const rig = scene()
    document.querySelector<HTMLElement>('[data-composer-card]')!.getBoundingClientRect =
      () => box(736, 70, 700, 98)
    const message = '很长的消息'.repeat(60)
    const echo = await rig.add('echo', message, false, 260, 570)
    const ghost = visual()
    ghost.getBoundingClientRect = () => box(400, 600, 300, 400)
    calls[0]!.animation.currentTime = 260
    echo.remove()
    await rig.add('user', message, false, 477.36, 570)
    const widths = (calls[2]?.frames ?? []).map(frame => Number.parseFloat(frame.width!))
    expect(widths[0]).toBeCloseTo(400, 6)
    expect(widths.at(-1)).toBeCloseTo(477.36, 6)
    expect(Math.max(...widths)).toBeCloseTo(477.36, 6)
    expect(widths.every((width, index) => index === 0 || width >= widths[index - 1]! - 0.01))
      .toBe(true)
  })

  it('preserves an attachment-only row without inventing a bubble', async () => {
    const rig = scene()
    const echo = await rig.add('echo', '', true)
    echo.remove()
    await rig.add('user', '', true)
    expect(calls).toHaveLength(0)
    expect(rig.flow.querySelector('[data-message-attachments]')).not.toBeNull()
    expect(rig.flow.querySelector('[data-smooth-funnel-visual]')).toBeNull()
  })

  it('uses the same flight for steering during an active reply', async () => {
    const rig = scene()
    const echo = await rig.add('steering-echo', 'continue')
    expect(calls).toHaveLength(2)
    expect(visualFrames().at(-1)?.width).toBe('60px')
    visual().getBoundingClientRect = () => box(300, 400, 160, 40)
    echo.remove()
    await rig.add('steering', 'continue')
    expect(calls).toHaveLength(4)
  })

  it('stops an abandoned local echo and its visual', async () => {
    const rig = scene()
    const echo = await rig.add('echo')
    expect(calls).toHaveLength(2)
    echo.remove()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(cancellations).toBeGreaterThan(0)
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
  })

  it('removes the visual when its conversation is unmounted', async () => {
    const rig = scene()
    await rig.add('echo')
    rig.flow.remove()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
  })

  it('cleans the visual if acknowledgement has no composer to retarget from', async () => {
    const rig = scene()
    const echo = await rig.add('echo')
    document.querySelector('[data-composer-card]')?.remove()
    echo.remove()
    await rig.add('user')
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
  })

  it('leaves loaded history still', () => {
    document.body.innerHTML = '<div data-chat-flow><div data-chat-flow-kind="user"><div class="host_bubble">older</div></div></div>'
    Element.prototype.animate = function (): Animation {
      throw new Error('history must not animate')
    }
    dispose = installSmoothMessageSend()
    expect(calls).toHaveLength(0)
  })

  it('honors reduced motion and cancels when switched off', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const rig = scene()
    await rig.add('echo')
    expect(calls).toHaveLength(0)
    dispose?.()
    dispose = undefined
    vi.unstubAllGlobals()
    let active = true
    let changed: (() => void) | undefined
    dispose = installSmoothMessageSend({
      enabled: () => active,
      subscribe: listener => { changed = listener; return () => { changed = undefined } },
    })
    await rig.add('echo', 'again')
    expect(calls).toHaveLength(2)
    active = false
    changed?.()
    expect(cancellations).toBeGreaterThan(0)
    await rig.add('echo', 'off')
    expect(calls).toHaveLength(2)
  })
})
