import type { BubblePerformanceReport } from '../performance.ts'

/** Short, bounded sampler covering the send gesture and its animation. */
export function createSendPerformance(
  enabled: () => boolean,
  publish: (report: BubblePerformanceReport) => void,
) {
  let session: { start: number; previous?: number; previousCallback?: number; report: BubblePerformanceReport } | undefined
  let frame = 0
  let deadline = 0
  let observer: PerformanceObserver | undefined

  const finish = (): void => {
    const current = session
    session = undefined
    cancelAnimationFrame(frame)
    frame = 0
    if (current !== undefined && observer !== undefined) {
      for (const entry of observer.takeRecords()) {
        if (entry.startTime >= current.start && current.report.longTaskMs.length < 32) {
          current.report.longTaskMs.push(entry.duration)
        }
      }
    }
    observer?.disconnect()
    observer = undefined
    if (current !== undefined && enabled()) {
      current.report.recordedAt = Date.now()
      publish(current.report)
    }
  }
  const tick = (timestamp: number): void => {
    frame = 0
    const current = session
    if (current === undefined) return
    if (!enabled()) { dispose(); return }
    const callbackNow = performance.now()
    current.report.maxCallbackLagMs = Math.max(current.report.maxCallbackLagMs ?? 0, callbackNow - timestamp)
    if (current.previousCallback === undefined) current.report.firstCallbackDelayMs = Math.max(0, callbackNow - current.start)
    else if (current.report.callbackFrameMs!.length < 512) {
      current.report.callbackFrameMs!.push(Math.max(0, callbackNow - current.previousCallback))
    }
    current.previousCallback = callbackNow
    if (current.previous === undefined) current.report.firstFrameDelayMs = Math.max(0, timestamp - current.start)
    else if (current.report.frameMs.length < 512) current.report.frameMs.push(Math.max(0, timestamp - current.previous))
    current.previous = timestamp
    if (timestamp >= deadline) finish()
    else frame = requestAnimationFrame(tick)
  }
  const begin = (): void => {
    if (!enabled()) return
    finish()
    const start = performance.now()
    session = { start, report: {
      recordedAt: 0, outcome: 'no-bubble', gestureToBubbleMs: null, firstFrameDelayMs: null,
      setupMs: 0, observerMs: 0, observerBatches: 0, geometryReads: 0, geometryMs: 0,
      keyframeUpdates: 0, frameMs: [], longTaskMs: [],
      gestureMs: 0, scrollMs: 0, maxScrollMs: 0, maxCallbackLagMs: 0, callbackFrameMs: [],
    } }
    deadline = start + 1500
    if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      observer = new PerformanceObserver(list => {
        const current = session
        if (current === undefined) return
        for (const entry of list.getEntries()) {
          if (entry.startTime >= current.start && current.report.longTaskMs.length < 32) {
            current.report.longTaskMs.push(entry.duration)
          }
        }
      })
      try { observer.observe({ type: 'longtask' }) } catch {
        observer.disconnect()
        observer = undefined
      }
    }
    frame = requestAnimationFrame(tick)
  }
  const dispose = (): void => {
    session = undefined
    cancelAnimationFrame(frame)
    frame = 0
    observer?.disconnect()
    observer = undefined
  }
  return {
    begin,
    gesture(start: number): void {
      if (session === undefined) return
      session.report.gestureMs = performance.now() - start
    },
    dispatched(start: number): void {
      if (session === undefined) return
      session.report.eventDispatchMs = performance.now() - start
    },
    scroll(start: number): void {
      if (session === undefined) return
      const elapsed = performance.now() - start
      session.report.scrollMs = (session.report.scrollMs ?? 0) + elapsed
      session.report.maxScrollMs = Math.max(session.report.maxScrollMs ?? 0, elapsed)
    },
    setup(start: number): void {
      if (session === undefined) return
      session.report.gestureToBubbleMs ??= Math.max(0, start - session.start)
      session.report.setupMs += performance.now() - start
    },
    mutation(start: number): void {
      if (session === undefined) return
      session.report.observerBatches++
      session.report.observerMs += performance.now() - start
    },
    geometry(start: number, updated: boolean): void {
      if (session === undefined) return
      session.report.geometryReads++
      session.report.geometryMs = (session.report.geometryMs ?? 0) + performance.now() - start
      if (updated) session.report.keyframeUpdates = (session.report.keyframeUpdates ?? 0) + 1
    },
    settled(finished: boolean): void {
      if (session === undefined) return
      session.report.outcome = finished ? 'finished' : 'cancelled'
      deadline = Math.min(deadline, performance.now() + 200)
    },
    dispose,
  }
}
