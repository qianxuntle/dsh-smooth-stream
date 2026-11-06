export interface TranscriptMetrics {
  capturedRows: number
  animatedRows: number
  shiftedRows: number
  maxShiftPx: number
  scrollCorrections: number
  scrollTimelineRows?: number
  anticipatedScrollPx?: number
}

/** Timing only: never include the message, DOM, session ID or request payload. */
export interface BubblePerformanceReport {
  recordedAt: number
  outcome: 'finished' | 'cancelled' | 'no-bubble'
  gestureToBubbleMs: number | null
  firstFrameDelayMs: number | null
  setupMs: number
  observerMs: number
  observerBatches: number
  geometryReads: number
  geometryMs?: number
  keyframeUpdates?: number
  gestureMs?: number
  eventDispatchMs?: number
  scrollMs?: number
  maxScrollMs?: number
  firstCallbackDelayMs?: number
  maxCallbackLagMs?: number
  callbackFrameMs?: number[]
  transcript?: TranscriptMetrics
  frameMs: number[]
  longTaskMs: number[]
}

/** Validate and copy only the bounded timing vocabulary from a Client report. */
export function parseBubblePerformance(value: unknown): BubblePerformanceReport | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const v = value as Record<string, unknown>
  const duration = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 60000
  const count = (n: unknown): n is number => duration(n) && Number.isInteger(n)
  const samples = (list: unknown, limit: number): list is number[] => Array.isArray(list)
    && list.length <= limit && list.every(duration)
  const t = typeof v.transcript === 'object' && v.transcript !== null ? v.transcript as Record<string, unknown> : undefined
  if (typeof v.recordedAt !== 'number' || !Number.isFinite(v.recordedAt)
    || !['finished', 'cancelled', 'no-bubble'].includes(String(v.outcome))
    || (v.gestureToBubbleMs !== null && !duration(v.gestureToBubbleMs))
    || (v.firstFrameDelayMs !== null && !duration(v.firstFrameDelayMs))
    || !duration(v.setupMs) || !duration(v.observerMs)
    || !count(v.observerBatches) || !count(v.geometryReads)
    || (v.geometryMs !== undefined && !duration(v.geometryMs))
    || (v.keyframeUpdates !== undefined && !count(v.keyframeUpdates))
    || ['gestureMs', 'eventDispatchMs', 'scrollMs', 'maxScrollMs', 'firstCallbackDelayMs', 'maxCallbackLagMs']
      .some(key => v[key] !== undefined && !duration(v[key]))
    || (v.callbackFrameMs !== undefined && !samples(v.callbackFrameMs, 512))
    || !samples(v.frameMs, 512) || !samples(v.longTaskMs, 32)) return undefined
  return {
    recordedAt: v.recordedAt,
    outcome: v.outcome as BubblePerformanceReport['outcome'],
    gestureToBubbleMs: v.gestureToBubbleMs as number | null,
    firstFrameDelayMs: v.firstFrameDelayMs as number | null,
    setupMs: v.setupMs, observerMs: v.observerMs,
    observerBatches: v.observerBatches, geometryReads: v.geometryReads,
    geometryMs: typeof v.geometryMs === 'number' ? v.geometryMs : 0,
    keyframeUpdates: typeof v.keyframeUpdates === 'number' ? v.keyframeUpdates : 0,
    ...Object.fromEntries(['gestureMs', 'eventDispatchMs', 'scrollMs', 'maxScrollMs', 'firstCallbackDelayMs', 'maxCallbackLagMs']
      .filter(key => typeof v[key] === 'number').map(key => [key, v[key]])),
    ...(Array.isArray(v.callbackFrameMs) ? { callbackFrameMs: [...v.callbackFrameMs] as number[] } : {}),
    ...(t !== undefined && count(t.capturedRows) && count(t.animatedRows) && count(t.shiftedRows)
      && duration(t.maxShiftPx) && count(t.scrollCorrections) ? { transcript: {
        capturedRows: t.capturedRows, animatedRows: t.animatedRows, shiftedRows: t.shiftedRows,
        maxShiftPx: t.maxShiftPx, scrollCorrections: t.scrollCorrections,
        ...(count(t.scrollTimelineRows) ? { scrollTimelineRows: t.scrollTimelineRows } : {}),
        ...(duration(t.anticipatedScrollPx) ? { anticipatedScrollPx: t.anticipatedScrollPx } : {}),
      } } : {}),
    frameMs: [...v.frameMs], longTaskMs: [...v.longTaskMs],
  }
}
