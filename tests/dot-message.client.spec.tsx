import { afterEach, describe, expect, it, vi } from 'vitest'
import { installSmoothMessageSend } from '../src/client/smoothMessageSend.ts'

const calls: Array<{ element: Element; frames: Array<{ width?: string; transform?: string; clipPath?: string; opacity?: number; offset?: number }> }> = []
let cancellations = 0
let dispose: (() => void) | undefined

function box(width: number, left = 0, top = 100): DOMRect {
  return { width, height: 36, left, right: left + width, top, bottom: top + 36, x: left, y: top,
    toJSON: () => ({}) } as DOMRect
}

function scene(): {
  flow: HTMLElement
  add(kind: 'echo' | 'user' | 'steering-echo' | 'steering', text?: string, attachmentOnly?: boolean): Promise<HTMLElement>
} {
  document.body.innerHTML = '<div data-conversation-scroll><div data-chat-flow></div></div><div data-composer-card><textarea data-composer-input></textarea></div>'
  document.querySelector<HTMLElement>('[data-composer-card]')!.getBoundingClientRect = () => box(736, 70, 300)
  const flow = document.querySelector<HTMLElement>('[data-chat-flow]')!
  flow.getBoundingClientRect = () => box(700, 70, 100)
  Element.prototype.animate = function (frames): Animation {
    calls.push({ element: this, frames: frames as Array<{ width?: string; transform?: string }> })
    return { cancel() { cancellations += 1 }, addEventListener() {} } as unknown as Animation
  }
  dispose = installSmoothMessageSend()
  return {
    flow,
    async add(kind, text = '你好', attachmentOnly = false) {
      const row = document.createElement('div')
      if (kind === 'echo' || kind === 'steering-echo') {
        row.setAttribute('data-submission-echo', '')
        if (kind === 'steering-echo') row.setAttribute('data-pending-steering', '')
      } else row.setAttribute('data-chat-flow-kind', kind)
      row.innerHTML = `<div data-slot="conversation.chat.node"><div class="host_userRow"><div class="host_userStack"><div data-message-attachments>photo.png</div>${attachmentOnly ? '' : `<div class="host_bubble">${text}</div>`}</div><button>Copy</button></div></div>`
      row.getBoundingClientRect = () => box(700, 70, 120)
      const bubble = row.querySelector<HTMLElement>('.host_bubble')
      if (bubble !== null) bubble.getBoundingClientRect = () => box(60, 710, 120)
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
    expect(calls).toHaveLength(3)
    const visual = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    const label = document.querySelector<HTMLElement>('[data-smooth-funnel-label]')!
    expect(calls[0]?.element).toBe(visual)
    expect(calls[1]?.element).toBe(label)
    expect(calls[2]?.element).toBe(bubble)
    expect(Number.parseFloat(visual.style.width)).toBeGreaterThan(300)
    expect(visual.textContent).toBe('')
    expect(label.textContent).toBe('你好')
    expect(calls[0]?.frames[1]?.offset).toBe(0.07)
    expect(calls[0]?.frames[1]?.transform).toBe('translate3d(30.24px, 100.8px, 0)')
    const shoulder = calls[0]?.frames.find(frame => frame.offset === 0.14)
    expect(shoulder?.transform).toContain('translate3d(24.48px,')
    const neck = calls[0]?.frames.find(frame => frame.offset === 0.27)
    expect(neck?.transform).toContain('translate3d(18.72px,')
    const width = (frame: typeof neck): number => Number.parseFloat(visual.style.width)
      - Number(/inset\(0 0 0 ([\d.]+)px/.exec(frame?.clipPath ?? '')?.[1])
    expect(width(shoulder)).toBeCloseTo(114, 1)
    expect(width(neck)).toBeCloseTo(56, 1)
    expect(neck?.clipPath).toContain('round 18px')
    expect(calls[1]?.frames.find(frame => frame.offset === 0.27)?.opacity).toBe(1)
    expect(calls[2]?.frames.find(frame => frame.offset === 0.86)?.opacity).toBe(0)
    expect(calls[0]?.frames[0]?.transform).toBe('translate3d(36px, 120px, 0)')
    expect(calls[0]?.frames.at(-1)?.transform).toContain('translate3d(0, 0, 0)')
    expect(calls.every(call => call.frames.every(frame => frame.width === undefined))).toBe(true)
    expect(echo.querySelector('[data-message-attachments]')).not.toBeNull()
    expect(document.querySelector('[data-send-flight-ghost]')).toBeNull()
    expect(document.querySelector('#dsh-smooth-stream-dot-message')).toBeNull()
  })

  it('contracts in place with an existing conversation and keeps the visual inside its scrolling flow', async () => {
    const rig = scene()
    document.querySelector<HTMLElement>('[data-composer-card]')!.getBoundingClientRect = () => box(736, 70, 210)
    await rig.add('user', '较早的消息')
    const echo = await rig.add('echo', '新的消息')
    const visual = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')!
    const label = document.querySelector<HTMLElement>('[data-smooth-funnel-label]')!
    expect(visual.parentElement).toBe(rig.flow)
    expect(label.parentElement).toBe(rig.flow)
    expect(visual.style.position).toBe('absolute')
    expect(rig.flow.style.position).toBe('relative')
    const frames = calls.find(call => call.element === visual)?.frames ?? []
    expect(frames.map(frame => frame.offset)).toEqual([0, 0.82, 1])
    expect(frames.every(frame => frame.transform === 'translate3d(0px, 0px, 0)' || frame.transform === 'translate3d(0, 0, 0)')).toBe(true)
    const visibleWidth = (clipPath?: string): number => Number.parseFloat(visual.style.width)
      - Number(/inset\(0 0 0 ([\d.]+)px/.exec(clipPath ?? '')?.[1])
    expect(visibleWidth(frames[0]?.clipPath)).toBeGreaterThan(300)
    expect(visibleWidth(frames[1]?.clipPath)).toBeCloseTo(60, 1)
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
    expect(frames.map(frame => frame.offset)).toEqual([0, 0.07, 0.14, 0.27, 1])
    expect(frames[0]?.transform).toBe('translate3d(36px, 120px, 0)')
    const neck = frames.find(frame => frame.offset === 0.27)
    const neckWidth = Number.parseFloat(visual.style.width)
      - Number(/inset\(0 0 0 ([\d.]+)px/.exec(neck?.clipPath ?? '')?.[1])
    expect(neckWidth).toBeCloseTo(56, 1)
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
    expect(calls).toHaveLength(3)
    expect(calls[0]?.frames.find(frame => frame.offset === 0.27)?.clipPath).toContain('round 18px')
    echo.remove()
    await rig.add('steering', 'continue')
    expect(calls).toHaveLength(6)
  })

  it('stops an abandoned local echo without a durable replacement', async () => {
    const rig = scene()
    const echo = await rig.add('echo')
    expect(calls).toHaveLength(3)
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
    expect(calls).toHaveLength(3)
    active = false
    changed?.()
    expect(cancellations).toBeGreaterThan(0)
    // Disabling also prevents any later sends from starting a contraction.
    await rig.add('echo', 'off')
    expect(calls).toHaveLength(3)
  })

})
