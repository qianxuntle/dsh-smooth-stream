import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSendPerformance } from '../components/smooth-bubble/src/client/sendPerformance.ts'
import { parseBubblePerformance, type BubblePerformanceReport } from '../components/smooth-bubble/src/performance.ts'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('send gesture timing', () => {
  it('records raw stalls from the gesture and uploads once after settling', () => {
    let time = 100
    let next!: FrameRequestCallback
    vi.spyOn(performance, 'now').mockImplementation(() => time)
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { next = callback; return 1 })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    vi.stubGlobal('PerformanceObserver', undefined)
    const reports: BubblePerformanceReport[] = []
    const capture = createSendPerformance(() => true, report => reports.push(report))
    capture.begin()
    next(116)
    time = 200
    capture.setup(180)
    capture.geometry(200, false)
    next(316)
    capture.settled(true)
    next(420)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({
      outcome: 'finished', gestureToBubbleMs: 80, firstFrameDelayMs: 16,
      setupMs: 20, geometryReads: 1, frameMs: [200, 104],
    })
    capture.dispose()
    expect(reports).toHaveLength(1)
  })

  it('drops unbounded samples and strips fields outside the timing vocabulary', () => {
    const report = {
      recordedAt: Date.now(), outcome: 'finished', gestureToBubbleMs: 10, firstFrameDelayMs: null,
      setupMs: 2, observerMs: 1, observerBatches: 2, geometryReads: 1, frameMs: [8, 120], longTaskMs: [100],
      message: 'must never be retained',
    }
    expect(parseBubblePerformance(report)).not.toHaveProperty('message')
    expect(parseBubblePerformance({ ...report, frameMs: Array(513).fill(8) })).toBeUndefined()
    expect(parseBubblePerformance({ ...report, setupMs: NaN })).toBeUndefined()
  })
})
