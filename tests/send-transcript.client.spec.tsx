import { afterEach, describe, expect, it, vi } from 'vitest'
import { box, createSendScene } from './helpers/send-scene.ts'

let scene: ReturnType<typeof createSendScene> | undefined
afterEach(() => {
  scene?.dispose()
  scene = undefined
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('send transcript displacement', () => {
  it('finds painted old messages through contents slots when the new send creates a different inner flow', async () => {
    scene = createSendScene()
    const old = await scene.add('user', 'existing conversation')
    const slot = document.createElement('div')
    slot.style.display = 'contents'
    const oldFlow = document.createElement('div')
    oldFlow.setAttribute('data-chat-flow', '')
    old.row.setAttribute('data-chat-anchor-key', 'old')
    oldFlow.append(old.row)
    slot.append(oldFlow)
    scene.flow.append(slot)
    let top = 200
    old.row.getBoundingClientRect = () => box(700, 70, top, 80)
    scene.send('next')
    top = 80
    const newFlow = document.createElement('div')
    newFlow.setAttribute('data-chat-flow', '')
    slot.append(newFlow)
    await scene.add('echo', 'next', 60, 36, false, newFlow)
    const transcript = scene.calls.find(call => call.element === old.row)
    expect(transcript?.frames[0]).toMatchObject({ translate: '0px 120px' })
    expect(scene.calls.filter(call => call.element.hasAttribute('data-smooth-funnel-visual'))).toHaveLength(1)
    expect(scene.calls.some(call => call.element === slot || call.element === newFlow)).toBe(false)
  })

  it('moves existing visible text with the bubble clock while leaving its final target independent', async () => {
    scene = createSendScene()
    const old = await scene.add('user', 'existing conversation')
    old.row.style.transform = 'translate3d(0, 3px, 0)'
    let top = 200
    old.row.getBoundingClientRect = () => box(700, 70, top, 80)
    scene.send('next')
    top = 80
    const incoming = await scene.add('echo', 'next')
    const bubble = scene.calls.find(call => call.element.hasAttribute('data-smooth-funnel-visual'))!
    const transcript = scene.calls.find(call => call.element === old.row)!
    expect(transcript.frames[0]).toMatchObject({ translate: '0px 120px', composite: 'add' })
    expect(transcript.frames.at(-1)).toMatchObject({ translate: '0px 0px' })
    expect(transcript.animation.startTime).toBe(bubble.animation.startTime)
    expect(transcript.options.duration).toBe(bubble.options.duration)
    expect(scene.calls.some(call => call.element === incoming.row)).toBe(false)
    expect(old.row.style.transform).toBe('translate3d(0, 3px, 0)')
    scene.finish()
    expect(transcript.cancel).toHaveBeenCalledOnce()
    expect(incoming.bubble!.style.visibility).toBe('')
  })

  it('yields to manual scrolling without cancelling the sent bubble', async () => {
    scene = createSendScene()
    const old = await scene.add('user', 'existing conversation')
    old.row.getBoundingClientRect = () => box(700, 70, 200, 80)
    scene.send('next')
    old.row.getBoundingClientRect = () => box(700, 70, 80, 80)
    await scene.add('echo', 'next')
    const bubble = scene.calls.find(call => call.element.hasAttribute('data-smooth-funnel-visual'))!
    const transcript = scene.calls.find(call => call.element === old.row)!
    scene.scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }))
    expect(transcript.cancel).toHaveBeenCalledOnce()
    expect(bubble.cancel).not.toHaveBeenCalled()
  })
})
