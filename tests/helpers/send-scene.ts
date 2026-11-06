import { vi } from 'vitest'
import { installSmoothMessageSend, type SmoothMessageSendOptions } from '../../components/smooth-bubble/src/client/smoothMessageSend.ts'

export function box(width: number, left = 0, top = 100, height = 36): DOMRect {
  return { width, height, left, right: left + width, top, bottom: top + height,
    x: left, y: top, toJSON: () => ({}) } as DOMRect
}

export async function flushMutations(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

/** Decode the visible box, independently of the overlay's fixed paint bounds. */
export function visibleFrame(element: Element, frame: Keyframe) {
  const values = String(frame.clipPath).match(/^inset\(0px ([\d.]+)px ([\d.]+)px 0px round ([\d.]+)px\)$/)
  if (values === null) throw new Error(`Invalid capsule clip: ${String(frame.clipPath)}`)
  return {
    width: Number.parseFloat((element as HTMLElement).style.width) - Number(values[1]),
    height: Number.parseFloat((element as HTMLElement).style.height) - Number(values[2]),
    radius: Number(values[3]),
  }
}

export function createSendScene(options: SmoothMessageSendOptions = {}) {
  document.body.innerHTML = '<div data-conversation-scroll><div data-chat-flow></div></div><div data-composer-card><textarea data-composer-input></textarea><button aria-label="Send message">Send</button><button aria-label="Attach file">Attach</button></div>'
  const scroll = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
  const flow = document.querySelector<HTMLElement>('[data-chat-flow]')!
  const card = document.querySelector<HTMLElement>('[data-composer-card]')!
  const input = document.querySelector<HTMLTextAreaElement>('[data-composer-input]')!
  scroll.getBoundingClientRect = () => box(900, 0, 0, 900)
  flow.getBoundingClientRect = () => box(700, 70, 100, 800)
  card.getBoundingClientRect = () => box(736, 70, 700, 60)
  input.getBoundingClientRect = () => box(680, 90, 710, 40)
  card.style.borderTopLeftRadius = '24px'
  const calls: Array<{
    element: Element
    frames: Keyframe[]
    options: KeyframeAnimationOptions
    animation: Animation
    setKeyframes: (next: Keyframe[]) => void
    cancel: () => void
  }> = []
  const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')
  Element.prototype.animate = function (
    this: Element, frames: Keyframe[] | PropertyIndexedKeyframes | null,
    options?: number | KeyframeAnimationOptions,
  ): Animation {
    const setKeyframes = vi.fn((next: Keyframe[]) => { call.frames = next })
    const animation = Object.assign(new EventTarget(), {
      currentTime: 0,
      startTime: 100,
      effect: { setKeyframes },
      play: vi.fn(),
      cancel: vi.fn(() => { animation.dispatchEvent(new Event('cancel')) }),
    }) as unknown as Animation
    const call = { element: this, frames: frames as Keyframe[],
      options: options as KeyframeAnimationOptions, animation, setKeyframes, cancel: animation.cancel }
    calls.push(call)
    return animation
  }
  const release = installSmoothMessageSend(options)
  const dispose = () => {
    release()
    if (originalAnimate === undefined) Reflect.deleteProperty(Element.prototype, 'animate')
    else Object.defineProperty(Element.prototype, 'animate', originalAnimate)
  }
  const add = async (kind: 'echo' | 'user' | 'steering-echo' | 'steering', text = '你好',
    width = 60, height = 36, attachmentOnly = false, mount: HTMLElement = flow) => {
    const row = document.createElement('div')
    if (kind === 'echo' || kind === 'steering-echo') {
      row.setAttribute('data-submission-echo', '')
      if (kind === 'steering-echo') row.setAttribute('data-pending-steering', '')
    } else row.setAttribute('data-chat-flow-kind', kind)
    const attachment = document.createElement('div')
    attachment.setAttribute('data-message-attachments', '')
    row.append(attachment)
    let bubble: HTMLElement | undefined
    if (!attachmentOnly) {
      bubble = document.createElement('div')
      bubble.className = 'host_bubble'
      bubble.textContent = text
      bubble.style.borderTopLeftRadius = '20px'
      bubble.getBoundingClientRect = () => box(width, 770 - width, 120, height)
      row.append(bubble)
    }
    mount.append(row)
    await flushMutations()
    return { row, bubble }
  }
  const send = (text = '你好') => {
    input.value = text
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  }
  const finish = (index = 0) => {
    calls[index]!.animation.currentTime = 520
    calls[index]!.animation.dispatchEvent(new Event('finish'))
  }
  return { scroll, flow, card, input, calls, dispose, add, send, finish }
}
