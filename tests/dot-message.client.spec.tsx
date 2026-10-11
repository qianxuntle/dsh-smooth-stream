import { afterEach, describe, expect, it, vi } from 'vitest'
import { installSmoothMessageSend } from '../src/client/smoothMessageSend.ts'

const calls: Array<{
  element: Element
  options?: KeyframeAnimationOptions
  frames: Array<{ width?: string; transform?: string; clipPath?: string; opacity?: number; offset?: number; easing?: string }>
}> = []
const FUNNEL_TIMING = 'linear'
let cancellations = 0
let dispose: (() => void) | undefined

function box(width: number, left = 0, top = 100, height = 36): DOMRect {
  return { width, height, left, right: left + width, top, bottom: top + height, x: left, y: top,
    toJSON: () => ({}) } as DOMRect
}

/** Left and bottom insets of a capsule clip such as `inset(0 8px 0 40px round 18px)`. */
function insets(clipPath?: string): { left: number; bottom: number } {
  const body = (clipPath ?? '').replace(/^inset\(/, '').replace(/\)$/, '').split(/\s+round\s+/)[0] ?? ''
  const parts = body.trim().split(/\s+/)
  const px = (value: string | undefined): number => Number.parseFloat(value ?? '0') || 0
  return { left: px(parts[3]), bottom: px(parts[2]) }
}

function scene(): {
  flow: HTMLElement
  add(kind: 'echo' | 'user' | 'steering-echo' | 'steering', text?: string, attachmentOnly?: boolean, bubbleWidth?: number, bubbleHeight?: number): Promise<HTMLElement>
} {
  document.body.innerHTML = '<div data-conversation-scroll><div data-chat-flow></div></div><div data-composer-card><textarea data-composer-input></textarea></div>'
  document.querySelector<HTMLElement>('[data-composer-card]')!.getBoundingClientRect = () => box(736, 70, 300, 60)
  const flow = document.querySelector<HTMLElement>('[data-chat-flow]')!
  flow.getBoundingClientRect = () => box(700, 70, 100)
  Element.prototype.animate = function (frames, options): Animation {
    calls.push({ element: this, options: options as KeyframeAnimationOptions, frames: frames as Array<{ width?: string; transform?: string }> })
    return { cancel() { cancellations += 1 }, addEventListener() {} } as unknown as Animation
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
      // The bubble's right edge is pinned at 770; its left edge moves with the
      // width, so a wide bubble sits inside the 700px row the way a real one does.
      if (bubble !== null) {
        bubble.getBoundingClientRect = () => box(bubbleWidth, 770 - bubbleWidth, 120, bubbleHeight)
      }
      flow.appendChild(row)
      await new Promise(resolve => setTimeout(resolve, 0))
      return row
    },
  }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  calls.length = 0
  cancellations = 0
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('native sent-bubble contraction', () => {
  it('moves the first composer from its centered slot to the bottom without moving later sends', async () => {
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
    card.getBoundingClientRect = () => box(736, 70, top)
    input.value = '你好'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    top = 650
    frame?.(performance.now())
    const drop = calls.find(call => call.element === card)
    expect(drop?.frames[0]?.transform).toBe('translate3d(0px, -350px, 0)')
    expect(drop?.frames[1]?.transform).toBe('translate3d(0, 0, 0)')
    expect(requested).toBe(1)
    await rig.add('user')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(requested).toBe(1)
  })

  it('starts the first composer drop from the send button, not an accessory button', () => {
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
    card.getBoundingClientRect = () => box(736, 70, top)
    accessory.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    expect(frame).toBeUndefined()
    send.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    top = 650
    frame?.(performance.now())
    expect(calls.find(call => call.element === card)?.frames[0]?.transform).toBe('translate3d(0px, -350px, 0)')
  })

  it('contracts the real bubble from the composer edge into its transcript box', async () => {
    const rig = scene()
    const echo = await rig.add('echo')
    const bubble = echo.querySelector<HTMLElement>('.host_bubble')!
    expect(calls).toHaveLength(4)
    const visual = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    const label = document.querySelector<HTMLElement>('[data-smooth-funnel-label]')!
    expect(calls[0]?.element).toBe(visual)
    expect(calls[1]?.element).toBe(label)
    const text = label.querySelector<HTMLElement>('[data-smooth-funnel-text]')
    expect(calls[2]?.element).toBe(text)
    expect(calls[3]?.element).toBe(bubble)
    // The text rides the capsule's visible left edge: it starts unoffset at the
    // input box's own padding and ends on the bubble's, so the native bubble can
    // take over without the text being redrawn into place.
    expect(calls[2]?.frames[0]?.transform).toBe('translate3d(0px, 0, 0)')
    expect(calls[2]?.frames.at(-1)?.transform).toBe('translate3d(640px, 0, 0)')
    // The capsule starts as the composer's own box: its width (clamped to the
    // transcript row) and its height, not the bubble's.
    expect(Number.parseFloat(visual.style.width)).toBeCloseTo(700, 1)
    expect(Number.parseFloat(visual.style.height)).toBeCloseTo(60, 1)
    expect(visual.textContent).toBe('')
    expect(label.textContent).toBe('你好')
    expect(calls[0]?.frames[1]?.offset).toBe(0.18)
    expect(calls[0]?.frames[1]?.transform).toBe('translate3d(30.24px, 151.2px, 0)')
    const shoulder = calls[0]?.frames.find(frame => frame.offset === 0.42)
    expect(shoulder?.transform).toContain('translate3d(24.48px,')
    const neck = calls[0]?.frames.find(frame => frame.offset === 0.68)
    expect(neck?.transform).toContain('translate3d(18.72px,')
    const width = (frame: typeof neck): number => Number.parseFloat(visual.style.width)
      - insets(frame?.clipPath).left
    // The middle waypoint keeps 45% of the composer-to-neck difference, so a
    // wide composer contracts across the flight instead of snapping shut. With
    // a 60px bubble the neck is that bubble's own width.
    expect(width(shoulder)).toBeCloseTo(348, 1)
    expect(width(neck)).toBeCloseTo(60, 1)
    expect(neck?.clipPath).toContain('round 18px')
    // The tall input box flattens onto the bubble's line before it arrives.
    expect(insets(calls[0]?.frames[0]?.clipPath).bottom).toBeCloseTo(0, 1)
    expect(insets(calls[0]?.frames[1]?.clipPath).bottom).toBeCloseTo(13.92, 1)
    expect(insets(shoulder?.clipPath).bottom).toBeCloseTo(21.12, 1)
    expect(insets(neck?.clipPath).bottom).toBeCloseTo(24, 1)
    // The right edge only travels the composer-to-bubble gap, so the contraction
    // is almost entirely on the left, which is the effect being asked for.
    expect(insets(neck?.clipPath).left).toBeGreaterThan(600)
    expect(calls[1]?.frames.find(frame => frame.offset === 0.68)?.opacity).toBe(1)
    expect(calls[3]?.frames.find(frame => frame.offset === 0.86)?.opacity).toBe(0)
    expect(calls[0]?.frames[0]?.transform).toBe('translate3d(36px, 180px, 0)')
    expect(calls[0]?.frames.at(-1)?.transform).toContain('translate3d(0, 0, 0)')
    expect(calls.every(call => call.frames.every(frame => frame.width === undefined))).toBe(true)
    expect(echo.querySelector('[data-message-attachments]')).not.toBeNull()
    expect(document.querySelector('[data-send-flight-ghost]')).toBeNull()
    expect(document.querySelector('#dsh-smooth-stream-dot-message')).toBeNull()
  })

  it('eases only the final approach so the capsule never brakes mid-flight', async () => {
    const rig = scene()
    await rig.add('echo')
    expect(calls).toHaveLength(4)
    // Every keyframe used to carry the funnel curve. That curve ends with a
    // ~0.11 slope and restarts at ~1.84, so all four waypoints braked the
    // capsule to a near stop and the next segment re-accelerated. Only the last
    // waypoint keeps the easing now: the segments before it stay linear so the
    // capsule keeps moving, and the arrival still eases into place.
    const easedOffsets = (call: typeof calls[number]): Array<number | undefined> =>
      call.frames.filter(frame => frame.easing !== undefined).map(frame => frame.offset)
    expect(easedOffsets(calls[0]!)).toEqual([0.68])
    expect(easedOffsets(calls[1]!)).toEqual([0.68])
    expect(calls.every(call => call.options?.easing === FUNNEL_TIMING)).toBe(true)
  })

  it('slides the flying text on the capsule edge at every instant, not only at the waypoints', async () => {
    const rig = scene()
    await rig.add('echo')
    const capsule = calls[0]?.frames ?? []
    const text = calls[2]?.frames ?? []
    // The crossfade stop carries opacity only. A browser drops such a stop when
    // it builds the clip's keyframe list, so the capsule's left edge keeps
    // interpolating straight across it — but mapping that stop into the text
    // slide read its missing clip as `inset()` and produced `translateX(0)`. The
    // text then walked back off the visible edge and had to shove itself the
    // whole way into the bubble again inside the last 14% of the flight, which
    // is the stall-then-hard-cut the effect is judged on.
    const geometry = capsule.filter(frame => frame.clipPath !== undefined)
    expect(text.map(frame => frame.offset)).toEqual(geometry.map(frame => frame.offset))
    expect(text.map(frame => frame.easing !== undefined)).toEqual([false, false, false, true, false])
    // Each stop parks the text exactly on that stop's clip edge, so the two
    // lists interpolate identically and the text cannot leave the edge between
    // them either.
    const slide = (frame: { transform?: string }): number =>
      Number.parseFloat(/translate3d\((-?[\d.]+)px/.exec(frame.transform ?? '')?.[1] ?? 'NaN')
    expect(text.map(slide)).toEqual(geometry.map(frame => insets(frame.clipPath).left))
    // And it only ever travels toward the bubble.
    const positions = text.map(slide)
    expect(positions).toEqual([...positions].sort((left, right) => left - right))
    expect(positions.at(-1)).toBe(640)
  })

  it('lays the flying text out in the bubble it lands in, so long messages keep their line breaks', async () => {
    // `white-space: pre` pinned the flying text to a single unwrapped line, so a
    // long message crossed the whole flight as one 2000px line and only folded
    // into the bubble's real lines during the crossfade — the text looked right
    // only once the animation was already over.
    const message = '很长的消息'.repeat(60)
    const rig = scene()
    const echo = await rig.add('echo', message)
    const bubble = echo.querySelector<HTMLElement>('.host_bubble')!
    const label = document.querySelector<HTMLElement>('[data-smooth-funnel-label]')!
    const text = label.querySelector<HTMLElement>('[data-smooth-funnel-text]')!
    // The line breaks on the way in have to be the bubble's, so the text is laid
    // out in the bubble's own box: its width, its padding, its wrapping rule.
    expect(text.style.whiteSpace).not.toBe('pre')
    expect(text.style.whiteSpace).toBe(getComputedStyle(bubble).whiteSpace)
    expect(text.style.width).toBe(`${bubble.getBoundingClientRect().width}px`)
    expect(text.style.boxSizing).toBe('border-box')
    expect(Number.parseFloat(text.style.padding)).toBe(Number.parseFloat(getComputedStyle(bubble).padding) || 0)
    // A wrapped message is taller than the composer, so the label has to be tall
    // enough to hold it or its last lines are cut away before the crossfade.
    expect(Number.parseFloat(label.style.height)).toBeGreaterThanOrEqual(bubble.getBoundingClientRect().height)
    // Truncating the text well under a real message's length is visible as lines
    // appearing during the crossfade, so the cap only has to bound a paste.
    expect(text.textContent).toBe(message)
  })

  it('sizes the capsule box for a message taller than the composer', async () => {
    // A multi-line message is routinely taller than the input box it left. The
    // capsule's box was sized from the composer alone, so its bottom inset went
    // negative, clamped to zero, and left the text hanging out under a capsule
    // that was never big enough to clip it.
    const rig = scene()
    // A 200px bubble under a 60px composer: the message is taller than the box
    // it left, which is the case that used to spill.
    await rig.add('echo', '很长的消息'.repeat(60), false, 200, 200)
    const capsule = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    const label = document.querySelector<HTMLElement>('[data-smooth-funnel-label]')!
    // Both boxes must be at least as tall as the bubble, so the clip can cut the
    // text down to it instead of the text hanging outside.
    expect(Number.parseFloat(capsule.style.height)).toBe(200)
    expect(Number.parseFloat(label.style.height)).toBe(200)
    // And every bottom inset is measured from that box, so none goes negative.
    const frames = calls.find(call => call.element === capsule)?.frames ?? []
    expect(frames.length).toBeGreaterThan(0)
    for (const frame of frames) expect(insets(frame.clipPath).bottom).toBeGreaterThanOrEqual(0)
    // The clip still closes all the way down to the bubble's own height.
    expect(insets(frames.at(-1)?.clipPath).bottom).toBeCloseTo(0, 1)
  })

  it('keeps the text glued to the edge across a retarget', async () => {
    const rig = scene()
    const echo = await rig.add('echo', '重新定位的消息')
    calls.length = 0
    echo.remove()
    await rig.add('user', '重新定位的消息')
    expect(calls).toHaveLength(4)
    const capsule = calls[0]?.frames ?? []
    const text = calls[2]?.frames ?? []
    const geometry = capsule.filter(frame => frame.clipPath !== undefined)
    expect(text.map(frame => frame.offset)).toEqual(geometry.map(frame => frame.offset))
    const slide = (frame: { transform?: string }): number =>
      Number.parseFloat(/translate3d\((-?[\d.]+)px/.exec(frame.transform ?? '')?.[1] ?? 'NaN')
    expect(text.map(slide)).toEqual(geometry.map(frame => insets(frame.clipPath).left))
    const positions = text.map(slide)
    expect(positions).toEqual([...positions].sort((left, right) => left - right))
  })

  it('still starts from the composer in an existing conversation and keeps the visual inside its scrolling flow', async () => {
    const rig = scene()
    document.querySelector<HTMLElement>('[data-composer-card]')!.getBoundingClientRect = () => box(736, 70, 210, 60)
    await rig.add('user', '较早的消息')
    const echo = await rig.add('echo', '新的消息')
    const visual = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    const label = document.querySelector<HTMLElement>('[data-smooth-funnel-label]')!
    expect(visual.parentElement).toBe(rig.flow)
    expect(label.parentElement).toBe(rig.flow)
    expect(visual.style.position).toBe('absolute')
    expect(rig.flow.style.position).toBe('relative')
    const frames = calls.find(call => call.element === visual)?.frames ?? []
    // The same funnel runs here: the flight begins at the composer's box even
    // though the transcript already has rows, because that is the effect.
    expect(frames.map(frame => frame.offset)).toEqual([0, 0.18, 0.42, 0.68, 0.86, 1])
    expect(frames.filter(frame => frame.easing !== undefined).map(frame => frame.offset)).toEqual([0.68])
    expect(frames[0]?.transform).toBe('translate3d(36px, 90px, 0)')
    const visibleWidth = (clipPath?: string): number => Number.parseFloat(visual.style.width)
      - insets(clipPath).left
    expect(visibleWidth(frames[0]?.clipPath)).toBeCloseTo(700, 1)
    expect(insets(frames[0]?.clipPath).bottom).toBeCloseTo(0, 1)
    expect(visibleWidth(frames.at(-1)?.clipPath)).toBeCloseTo(60, 1)
    expect(insets(frames.at(-1)?.clipPath).bottom).toBeCloseTo(24, 1)
    echo.remove()
    await rig.add('user', '新的消息')
    expect(document.querySelectorAll('[data-smooth-funnel-visual]')).toHaveLength(1)
    expect(document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')?.parentElement).toBe(rig.flow)
  })

  it('uses a flow-anchored funnel when existing messages leave room above the composer', async () => {
    const rig = scene()
    await rig.add('user', '较早的消息')
    await rig.add('echo', '新的消息')
    const visual = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    expect(visual.parentElement).toBe(rig.flow)
    expect(visual.style.position).toBe('absolute')
    const frames = calls.find(call => call.element === visual)?.frames ?? []
    expect(frames.map(frame => frame.offset)).toEqual([0, 0.18, 0.42, 0.68, 0.86, 1])
    // Start transform is the composer's own top edge (300) minus the bubble's
    // (120): the capsule begins where the input box is, not above it.
    expect(frames[0]?.transform).toBe('translate3d(36px, 180px, 0)')
    const neck = frames.find(frame => frame.offset === 0.68)
    const neckWidth = Number.parseFloat(visual.style.width) - insets(neck?.clipPath).left
    // The neck is the bubble's own width: this bubble is 60px, so the flight
    // funnels from the 736px composer down to the box it is landing in.
    expect(neckWidth).toBeCloseTo(60, 1)
  })

  it('keeps a wide bubble near its own width instead of collapsing it to a narrow neck', async () => {
    // A long reply fills the row: the bubble is 640px inside a 700px row, and the
    // composer above it is 736px. Forcing the flight through a 72px neck invents a
    // contraction the real boxes do not have — the widest moment of the trip is
    // the takeoff, so the capsule has to stay wide the whole way in.
    const rig = scene()
    await rig.add('echo', '很长的消息'.repeat(40), false, 640)
    const visual = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    const frames = calls.find(call => call.element === visual)?.frames ?? []
    const neck = frames.find(frame => frame.offset === 0.68)
    const neckWidth = Number.parseFloat(visual.style.width) - insets(neck?.clipPath).left
    expect(neckWidth).toBeGreaterThan(640 * 0.9)
  })

  it('still funnels a short bubble down toward its own narrow width', async () => {
    // The short case is the one the funnel was drawn for: a 60px bubble under a
    // 736px composer must keep a pronounced contraction, or the effect is gone.
    const rig = scene()
    await rig.add('echo', '好的')
    const visual = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    const frames = calls.find(call => call.element === visual)?.frames ?? []
    const neck = frames.find(frame => frame.offset === 0.68)
    const neckWidth = Number.parseFloat(visual.style.width) - insets(neck?.clipPath).left
    // 736px composer down to a 60px bubble: a real, pronounced contraction.
    expect(neckWidth).toBeCloseTo(60, 0)
    expect(neckWidth).toBeLessThan(736 * 0.5)
  })

  it('preserves attachment-only structure without creating a bubble', async () => {
    const rig = scene()
    const echo = await rig.add('echo', '', true)
    echo.remove()
    await rig.add('user', '', true)
    expect(calls).toHaveLength(0)
    expect(rig.flow.querySelector('[data-message-attachments]')).not.toBeNull()
    expect(rig.flow.querySelector('[data-smooth-send-bubble], [data-smooth-send-status]')).toBeNull()
  })

  it('uses the same funnel for a steering message during an active reply', async () => {
    const rig = scene()
    const echo = await rig.add('steering-echo', 'continue')
    expect(calls).toHaveLength(4)
    expect(calls[0]?.frames.find(frame => frame.offset === 0.68)?.clipPath).toContain('round 18px')
    echo.remove()
    await rig.add('steering', 'continue')
    expect(calls).toHaveLength(8)
  })

  it('stops an abandoned local echo without a durable replacement', async () => {
    const rig = scene()
    const echo = await rig.add('echo')
    expect(calls).toHaveLength(4)
    echo.remove()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(cancellations).toBeGreaterThan(0)
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
    expect(document.querySelector('[data-smooth-funnel-label]')).toBeNull()
  })

  it('removes the funnel when its conversation is unmounted', async () => {
    const rig = scene()
    await rig.add('echo')
    expect(document.querySelector('[data-smooth-funnel-visual]')).not.toBeNull()
    rig.flow.remove()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
    expect(document.querySelector('[data-smooth-funnel-label]')).toBeNull()
  })

  it('cleans both temporary visuals if acknowledgement cannot start a replacement', async () => {
    const rig = scene()
    const echo = await rig.add('echo')
    document.querySelector('[data-composer-card]')?.remove()
    echo.remove()
    await rig.add('user')
    expect(document.querySelector('[data-smooth-funnel-visual]')).toBeNull()
    expect(document.querySelector('[data-smooth-funnel-label]')).toBeNull()
  })

  it('leaves loaded history still', () => {
    document.body.innerHTML = '<div data-chat-flow><div data-chat-flow-kind="user"><div class="host_bubble">older</div></div></div>'
    Element.prototype.animate = function (): Animation {
      calls.push({ element: this, frames: [] })
      return { cancel() {}, addEventListener() {} } as unknown as Animation
    }
    dispose = installSmoothMessageSend()
    expect(calls).toHaveLength(0)
  })

  it('honors reduced motion and cancels when the plugin is switched off', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const rig = scene()
    document.querySelector<HTMLTextAreaElement>('[data-composer-input]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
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
    expect(calls).toHaveLength(4)
    active = false
    changed?.()
    expect(cancellations).toBeGreaterThan(0)
    // Disabling also prevents any later sends from starting a contraction.
    await rig.add('echo', 'off')
    expect(calls).toHaveLength(4)
  })

})
