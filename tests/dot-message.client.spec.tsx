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

/**
 * The flight's curve, mirrored from the module. The capsule covers a share of the
 * distance that grows along one cubic-bezier for the whole trip, so a test can
 * ask where it should be at any point instead of hard-coding waypoint stops.
 */
function flightCurve(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  const [x1, y1, x2, y2] = [0.35, 0.2, 0.5, 1]
  const coef = (p1: number, p2: number): [number, number, number] =>
    [1 - 3 * p2 + 3 * p1, 3 * p2 - 6 * p1, 3 * p1]
  const [ax, bx, cx] = coef(x1, x2)
  const [ay, by, cy] = coef(y1, y2)
  const fx = (s: number): number => ((ax * s + bx) * s + cx) * s
  const fy = (s: number): number => ((ay * s + by) * s + cy) * s
  let lo = 0, hi = 1, s = t
  for (let i = 0; i < 60; i++) {
    if (fx(s) < t) lo = s; else hi = s
    s = (lo + hi) / 2
  }
  return fy(s)
}

/** Distance still to travel at a point of the flight, as a share of the whole. */
const remainingAt = (t: number): number => 1 - flightCurve(t)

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
    // One smooth run, not four waypoints joined by straight lines. The waypoint
    // version was 16/32/48% of the distance done at 18/42/68% of the time, which
    // left half the trip in the last third — the capsule pushed right first and
    // only then pulled up. This curve is 17/54/87%, the profile the demo settles
    // on, and every stop sits on it.
    expect(calls[0]?.frames.map(frame => frame.offset)).toEqual([0, 0.86, 1])
    for (const frame of (calls[0]?.frames ?? []).slice(0, -1)) {
      expect(frame.easing).toBe('cubic-bezier(0.35, 0.2, 0.5, 1)')
    }
    const dx = 36, dy = 180
    const at = (offset: number): { x: number; y: number } => {
      const frame = calls[0]?.frames.find(candidate => candidate.offset === offset)
      // The final stop is written as plain `translate3d(0, 0, 0)`.
      const found = /translate3d\((-?[\d.]+)(?:px)?, (-?[\d.]+)(?:px)?,/.exec(frame?.transform ?? '')
      return { x: Number.parseFloat(found?.[1] ?? 'NaN'), y: Number.parseFloat(found?.[2] ?? 'NaN') }
    }
    // Checked against the curve itself rather than restated by hand: the two axes
    // share one progress, which is what keeps the motion a single line.
    for (const offset of [0, 0.86, 1]) {
      const point = at(offset)
      expect(point.x).toBeCloseTo(dx * remainingAt(offset), 1)
      expect(point.y).toBeCloseTo(dy * remainingAt(offset), 1)
    }
    // The profile itself, evaluated where there is no stop to read: half the
    // distance is covered by 42% of the flight, not by 68% of it. This is the
    // whole point of the change.
    expect(flightCurve(0.18)).toBeCloseTo(0.167, 2)
    expect(flightCurve(0.42)).toBeCloseTo(0.537, 2)
    expect(flightCurve(0.68)).toBeCloseTo(0.870, 2)
    // The capsule starts as the composer's own box and lands on the bubble's: the
    // visible width is the composer's on the first frame and the bubble's on the
    // last, and the right edge never moves.
    const visibleWidth = (frame: (typeof calls)[number]['frames'][number] | undefined): number =>
      Number.parseFloat(visual.style.width) - insets(frame?.clipPath).left
    expect(visibleWidth(calls[0]?.frames[0])).toBeCloseTo(700, 1)
    expect(visibleWidth(calls[0]?.frames.at(-1))).toBeCloseTo(60, 1)
    expect(calls[0]?.frames.at(-1)?.clipPath).toContain('round 18px')
    // The tall input box flattens onto the bubble's line as it travels: the bottom
    // inset is the part of the flattening still to do, so it is zero at takeoff
    // (the box is the composer exactly) and the whole difference on arrival.
    const bottomAt = (offset: number): number =>
      insets(calls[0]?.frames.find(frame => frame.offset === offset)?.clipPath).bottom
    expect(bottomAt(0)).toBeCloseTo(0, 1)
    expect(bottomAt(1)).toBeCloseTo(24, 1)
    // The right edge only travels the composer-to-bubble gap, so the contraction
    // is almost entirely on the left, which is the effect being asked for.
    expect(insets(calls[0]?.frames.at(-1)?.clipPath).left).toBeGreaterThan(600)
    expect(calls[1]?.frames.at(-1)?.opacity).toBe(0)
    expect(calls[3]?.frames.find(frame => frame.offset === 0.86)?.opacity).toBe(0)
    expect(calls[0]?.frames[0]?.transform).toBe('translate3d(36px, 180px, 0)')
    expect(calls[0]?.frames.at(-1)?.transform).toContain('translate3d(0, 0, 0)')
    // Only the text column animates its width. The capsule's box is fixed and the
    // clip does the contracting, so a width keyframe on the ghost or the label
    // would fight the clip that is already sizing them.
    expect(calls[0]?.frames.every(frame => frame.width === undefined)).toBe(true)
    expect(calls[1]?.frames.every(frame => frame.width === undefined)).toBe(true)
    expect(calls[3]?.frames.every(frame => frame.width === undefined)).toBe(true)
    expect(calls[2]?.frames.every(frame => typeof frame.width === 'string')).toBe(true)
    expect(echo.querySelector('[data-message-attachments]')).not.toBeNull()
    expect(document.querySelector('[data-send-flight-ghost]')).toBeNull()
    expect(document.querySelector('#dsh-smooth-stream-dot-message')).toBeNull()
  })

  it('carries the whole flight on one smooth curve instead of braking at waypoints', async () => {
    const rig = scene()
    await rig.add('echo')
    expect(calls).toHaveLength(4)
    // Every stop carries the same curve, so the capsule accelerates once and
    // settles once. The waypoint version put the funnel's easing on the last
    // segment only — that curve ends at a ~0.11 slope and restarts at ~1.84, so
    // giving it to all four stops braked the capsule to a near stop at each one.
    // With a single run there is nothing to brake against mid-flight.
    const easedOffsets = (call: typeof calls[number]): Array<number | undefined> =>
      call.frames.filter(frame => frame.easing !== undefined).map(frame => frame.offset)
    expect(easedOffsets(calls[0]!)).toEqual([0, 0.86])
    expect(easedOffsets(calls[1]!)).toEqual([0, 0.86])
    expect(calls.every(call => call.options?.easing === FUNNEL_TIMING)).toBe(true)
  })

  it('slides the flying text on the capsule edge at every instant, not only at the stops', async () => {
    const rig = scene()
    await rig.add('echo')
    const capsule = calls[0]?.frames ?? []
    const text = calls[2]?.frames ?? []
    // The text slide has to be built from exactly the stops that carry a clip. A
    // stop the browser drops when it builds the clip's keyframe list (an opacity
    // only one) reads back as `inset()` and becomes `translateX(0)`: the text
    // walked off the visible edge and had to shove itself the whole way into the
    // bubble again inside the last slice of the flight, which is the
    // stall-then-hard-cut the effect is judged on.
    const geometry = capsule.filter(frame => frame.clipPath !== undefined)
    expect(text.map(frame => frame.offset)).toEqual(geometry.map(frame => frame.offset))
    expect(text.map(frame => frame.easing !== undefined)).toEqual([true, true, false])
    expect(geometry.map(frame => frame.offset)).toEqual([0, 0.86, 1])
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

  it('re-wraps the flying text as the capsule narrows, and lands on the bubble width', async () => {
    // Two ways this went wrong. Pinning `white-space: pre` sent a long message
    // across as one 2000px line that only folded during the crossfade. Laying it
    // out once at the bubble's width fixed that but froze the other end: the text
    // was one narrow pre-baked column from the very first frame — seven lines wide
    // where the composer showed two — so it slid across as a template instead of
    // folding. The column now follows the capsule's visible width at every stop.
    const message = '很长的消息'.repeat(60)
    const rig = scene()
    const echo = await rig.add('echo', message)
    const bubble = echo.querySelector<HTMLElement>('.host_bubble')!
    const label = document.querySelector<HTMLElement>('[data-smooth-funnel-label]')!
    const text = label.querySelector<HTMLElement>('[data-smooth-funnel-text]')!
    // Wrapping rules still come from the bubble, so the breaks land in the same
    // places once the columns are the same width.
    expect(text.style.whiteSpace).not.toBe('pre')
    expect(text.style.whiteSpace).toBe(getComputedStyle(bubble).whiteSpace)
    expect(text.style.boxSizing).toBe('border-box')
    expect(Number.parseFloat(text.style.padding)).toBe(Number.parseFloat(getComputedStyle(bubble).padding) || 0)
    // The column starts as wide as the flight starts — the composer's own width,
    // which is what the capsule shows on the first frame — and closes down to the
    // bubble's, so the handover at the end has nothing left to re-wrap.
    const composerWidth = 700
    expect(Number.parseFloat(text.style.width)).toBeCloseTo(composerWidth, 1)
    const widthFrames = (calls[2]?.frames ?? []).map(frame => Number.parseFloat(frame.width ?? 'NaN'))
    expect(widthFrames.every(width => Number.isFinite(width))).toBe(true)
    expect(widthFrames[0]).toBeCloseTo(composerWidth, 1)
    expect(widthFrames.at(-1)).toBeCloseTo(bubble.getBoundingClientRect().width, 1)
    expect(widthFrames).toEqual([...widthFrames].sort((left, right) => right - left))
    // Each stop is exactly the capsule's visible width there: the box minus the
    // clip's left inset. That is what makes the re-wrap land where the reader can
    // see it instead of being cut off at the capsule's edge.
    const visual = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    const capsuleFrames = (calls[0]?.frames ?? []).filter(frame => frame.clipPath !== undefined)
    expect(widthFrames).toEqual(capsuleFrames.map(frame =>
      Number.parseFloat(visual.style.width) - insets(frame.clipPath).left))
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
    expect(frames.map(frame => frame.offset)).toEqual([0, 0.86, 1])
    expect(frames.filter(frame => frame.easing !== undefined).map(frame => frame.offset)).toEqual([0, 0.86])
    expect(frames[0]?.transform).toBe('translate3d(36px, 90px, 0)')
    const visibleWidth = (clipPath?: string): number => Number.parseFloat(visual.style.width)
      - insets(clipPath).left
    expect(visibleWidth(frames[0]?.clipPath)).toBeCloseTo(700, 1)
    // The box is the composer's own on the first frame and the bubble's on the
    // last, so the clip's bottom inset is the part of the flattening still to do.
    expect(insets(frames[0]?.clipPath).bottom).toBeCloseTo(0, 1)
    expect(visibleWidth(frames.at(-1)?.clipPath)).toBeCloseTo(60, 1)
    // The composer hands back its extra height over the flight: 24px of it here,
    // and the arrival stop is already 97.7% of the way there.
    expect(insets(frames.at(-1)?.clipPath).bottom).toBeCloseTo(24, 1)
    expect(insets(frames.at(-2)?.clipPath).bottom).toBeCloseTo(23.5, 1)
    expect(calls[0]?.frames.at(-1)?.clipPath).toContain('round 18px')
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
    expect(frames.map(frame => frame.offset)).toEqual([0, 0.86, 1])
    // Start transform is the composer's own top edge (300) minus the bubble's
    // (120): the capsule begins where the input box is, not above it.
    expect(frames[0]?.transform).toBe('translate3d(36px, 180px, 0)')
    // It funnels from the 736px composer down to the box it is landing in: the
    // visible width is the composer's on the first frame and the bubble's on the
    // last, with the contraction spread along the curve in between.
    const visibleWidth = (clipPath?: string): number =>
      Number.parseFloat(visual.style.width) - insets(clipPath).left
    expect(visibleWidth(frames[0]?.clipPath)).toBeCloseTo(700, 1)
    expect(visibleWidth(frames.at(-1)?.clipPath)).toBeCloseTo(60, 1)
    for (const [index, offset] of [[1, 0.86]] as const) {
      const frame = frames[index]
      expect(visibleWidth(frame?.clipPath)).toBeCloseTo(700 + (60 - 700) * flightCurve(offset), 1)
    }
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
    const visibleWidth = (clipPath?: string): number =>
      Number.parseFloat(visual.style.width) - insets(clipPath).left
    // Most of the way through, the capsule is still close to the bubble's width.
    const late = frames.at(-2)
    expect(visibleWidth(late?.clipPath)).toBeGreaterThan(640 * 0.95)
  })

  it('still funnels a short bubble down toward its own narrow width', async () => {
    // The short case is the one the funnel was drawn for: a 60px bubble under a
    // 736px composer must keep a pronounced contraction, or the effect is gone.
    const rig = scene()
    await rig.add('echo', '好的')
    const visual = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    const frames = calls.find(call => call.element === visual)?.frames ?? []
    const visibleWidth = (clipPath?: string): number =>
      Number.parseFloat(visual.style.width) - insets(clipPath).left
    // 736px composer down to a 60px bubble: a real, pronounced contraction.
    expect(visibleWidth(frames.at(-1)?.clipPath)).toBeCloseTo(60, 0)
    expect(visibleWidth(frames.at(-1)?.clipPath)).toBeLessThan(736 * 0.5)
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
    expect(calls[0]?.frames.at(-1)?.clipPath).toContain('round 18px')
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
