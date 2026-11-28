/**
 * Shared browser-side diagnostics state.
 *
 * The settings card owns persistence. This module is the live bridge used by
 * the renderer and the chat-side panel: renderer loops publish measurements,
 * while panel edits are staged through the settings-card controller.
 */

import { createSnapshotStore, type SnapshotStore } from './clientStore.ts'
import {
  DEFAULT_STREAM_DEBUG_TUNING,
  type StreamDebugTuning,
  type StreamSettings,
} from '../settings.ts'

export interface DebugMetrics {
  fps: number | null
  frameMs: number | null
  fpsDegraded: boolean
  streamActive: boolean
  streamBacklog: number
  streamSpeedCps: number
  streamTargetChars: number
  streamDisplayedChars: number
  followActive: boolean
  followLagPx: number
  followVelocityPxPerSec: number
  followReservePx: number
  followCapacityPx: number
  followRevealScale: number
  followFollowing: boolean
  followConstrained: boolean
  /**
   * Terminal-follow phase. `terminal-drain` (producer stopped, reveal queue
   * still owes text) and `host-cascade` (host swapping status / collapsing
   * Think / mounting the tail) need OPPOSITE corrections, so they must be
   * distinguishable in the panel rather than inferred from `followActive`.
   */
  followTerminalPhase: FollowTerminalPhase
  /** Physical owned bottom margin currently written into the DOM. */
  followRunwayPx: number
  /** Budget the terminal phase may spend, capped by the runway. */
  followTerminalBudgetPx: number
  /** `runwayPx - visibleReserve`: the term that turns into visible motion. */
  followBaselineShiftPx: number
  /** Screen-space reading-anchor delta this frame (null when unmeasurable). */
  followAnchorDeltaPx: number | null
  /** Reveal characters the smoother still owes after the producer stopped. */
  followRemainingRevealChars: number
  scrollTop: number | null
  scrollHeight: number | null
  clientHeight: number | null
  lastUpdatedMs: number | null
}

export type FollowTerminalPhase = 'live' | 'terminal-drain' | 'host-cascade' | 'natural'

/**
 * Allocation-free read of the newest stream metric. The follower polls this
 * every frame to learn whether the producer has stopped while reveal work
 * remains, and `getSnapshot()` would allocate a fresh state object per frame
 * just to answer one boolean.
 */
export function readNewestStreamMetric(): { producerComplete: boolean; backlog: number } | null {
  let newest: StreamMetric | undefined
  for (const candidate of streamMetrics.values()) {
    if (newest === undefined || candidate.updatedAt > newest.updatedAt) newest = candidate
  }
  if (newest === undefined) return null
  return { producerComplete: newest.producerComplete, backlog: newest.backlog }
}

export interface DebugRuntimeState {
  available: boolean
  enabled: boolean
  /** Collection may remain active while the panel is disabled. */
  collecting?: boolean
  writable: boolean
  dirty: boolean
  status: 'loading' | 'ready' | 'unavailable'
  tuning: StreamDebugTuning
  metrics: DebugMetrics
}

export type DebugSettingsPatch = Partial<Pick<StreamSettings, 'debugEnabled' | 'debugTuning'>>

export interface DebugPanelFace {
  hooks: {
    debugRuntime: SnapshotStore<DebugRuntimeState>
  }
  edit: (patch: DebugSettingsPatch) => void
  save: () => void
  discard: () => void
  reset: () => void
}

interface DebugSettingsActions {
  edit: (patch: DebugSettingsPatch) => void
  save: () => void
  discard: () => void
}

interface StreamMetric {
  backlog: number
  speedCps: number
  targetChars: number
  displayedChars: number
  active: boolean
  /**
   * The producer (model stream) has stopped even if the reveal queue still owes
   * characters. The follower needs exactly this bit to tell a `terminal-drain`
   * from live streaming, and it cannot be derived from `backlog > 0` alone.
   */
  producerComplete: boolean
  updatedAt: number
}

interface FollowMetric {
  lagPx: number
  velocityPxPerSec: number
  reservePx: number
  capacityPx: number
  revealScale: number
  following: boolean
  constrained: boolean
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  active: boolean
  terminalPhase: FollowTerminalPhase
  runwayPx: number
  terminalBudgetPx: number
  baselineShiftPx: number
  readingAnchorDeltaPx: number | null
  remainingRevealChars: number
  updatedAt: number
}

const EMPTY_METRICS: DebugMetrics = {
  fps: null,
  frameMs: null,
  fpsDegraded: false,
  streamActive: false,
  streamBacklog: 0,
  streamSpeedCps: 0,
  streamTargetChars: 0,
  streamDisplayedChars: 0,
  followActive: false,
  followLagPx: 0,
  followVelocityPxPerSec: 0,
  followReservePx: 0,
  followCapacityPx: 0,
  followRevealScale: 1,
  followFollowing: false,
  followConstrained: false,
  followTerminalPhase: 'live',
  followRunwayPx: 0,
  followTerminalBudgetPx: 0,
  followBaselineShiftPx: 0,
  followAnchorDeltaPx: null,
  followRemainingRevealChars: 0,
  scrollTop: null,
  scrollHeight: null,
  clientHeight: null,
  lastUpdatedMs: null,
}

const INITIAL_STATE: DebugRuntimeState = {
  available: false,
  enabled: false,
  collecting: false,
  writable: false,
  dirty: false,
  status: 'loading',
  tuning: { ...DEFAULT_STREAM_DEBUG_TUNING },
  metrics: EMPTY_METRICS,
}

const store = createSnapshotStore<DebugRuntimeState>(INITIAL_STATE)
const streamMetrics = new Map<string, StreamMetric>()
const followMetrics = new Map<HTMLElement, FollowMetric>()
let actions: DebugSettingsActions | undefined
let lastMetricPublish = 0
let backgroundCollection = false
const FRAME_HISTORY_SIZE = 4096
const frameTimes = new Float64Array(FRAME_HISTORY_SIZE)
const frameDeltas = new Float64Array(FRAME_HISTORY_SIZE)
let frameCount = 0
let frameIndex = 0
let lastFrameTime = -Infinity

/**
 * Per-frame work of the shared clock, split into the three phases.
 *
 * The clock runs its reads, its simulation and its writes in one frame, so
 * this is the only place that can say where a slow frame actually went: a
 * frame that spends its time in READS is paying for geometry the engine
 * measured after it had already written, and a frame that spends it in WRITES
 * is paying for style churn.
 */
const WORK_HISTORY_SIZE = 512
const workReadMs = new Float64Array(WORK_HISTORY_SIZE)
const workSimulateMs = new Float64Array(WORK_HISTORY_SIZE)
const workWriteMs = new Float64Array(WORK_HISTORY_SIZE)
const workTasks = new Float64Array(WORK_HISTORY_SIZE)
const workLayoutMs = new Float64Array(WORK_HISTORY_SIZE)
let workCount = 0
let workIndex = 0

/**
 * The same split, published for the debug panel.
 *
 * The panel is the one surface the user already has open next to the
 * conversation, so putting the frame budget there means the question "where
 * did the frame go" is answered without opening a profiler.
 */
export interface FrameWorkSummary {
  samples: number
  readMs: number
  simulateMs: number
  writeMs: number
  tasks: number
  /** The browser's own layout cost for the current DOM, per frame. */
  layoutMs: number
}

/**
 * Named hot-path counters.
 *
 * These answer "which part of the engine is expensive" without a profiler:
 * each site reports how often it ran and how long it took, and the snapshot
 * exposes the totals. A counter that is high in CALLS but cheap in MS is
 * noise; one that is high in MS is the cost.
 */
export interface HotPathCounter {
  calls: number
  totalMs: number
  maxMs: number
}

const hotPathCounters = new Map<string, HotPathCounter>()

export function reportHotPath(name: string, durationMs: number): void {
  let counter = hotPathCounters.get(name)
  if (counter === undefined) {
    counter = { calls: 0, totalMs: 0, maxMs: 0 }
    hotPathCounters.set(name, counter)
  }
  counter.calls += 1
  counter.totalMs += durationMs
  if (durationMs > counter.maxMs) counter.maxMs = durationMs
}

/**
 * Long Animation Frame accounting.
 *
 * Chromium reports every frame that ran long, with the time spent in
 * scripting, in style and layout, and — crucially — the time spent in
 * FORCED style and layout: a read that had to wait for a layout because a
 * write had just dirtied the DOM. That number is what separates "the frame
 * was simply busy" from "the frame re-ran layout because a read followed a
 * write", and it is the difference between two completely different fixes.
 */
export interface LoafSummary {
  frames: number
  meanDurationMs: number
  maxDurationMs: number
  meanBlockingMs: number
  /**
   * Mean time the frame spent before rendering began — script.
   * The remainder is the browser's own style, layout and paint.
   */
  meanScriptMs: number
  meanRenderMs: number
  /** Script invokers inside long frames, by total duration. */
  scripts: Array<{ name: string, invoker: string, totalMs: number, calls: number }>
}

const loafFrames: number[] = []
const loafBlocking: number[] = []
const loafScript: number[] = []
const loafRender: number[] = []
const loafScripts = new Map<string, { name: string, invoker: string, totalMs: number, calls: number }>()
let loafObserver: PerformanceObserver | null = null

function installLoafObserver(): void {
  if (loafObserver !== null) return
  if (typeof PerformanceObserver === 'undefined') return
  const supported = (PerformanceObserver as unknown as { supportedEntryTypes?: string[] }).supportedEntryTypes
  if (supported !== undefined && !supported.includes('long-animation-frame')) return
  try {
    loafObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const frame = entry as PerformanceEntry & {
          blockingDuration?: number
          scripts?: Array<{ name?: string, invokerType?: string, invoker?: string, duration?: number }>
          renderStart?: number
          styleAndLayoutStart?: number
          startTime?: number
        }
        loafFrames.push(frame.duration)
        loafBlocking.push(frame.blockingDuration ?? 0)
        // `renderStart` marks when the browser left the script phase and
        // began rendering. The gap from the frame's start is script time;
        // everything after it is the browser's style, layout and paint.
        const script = Math.max(0, (frame.renderStart ?? 0) - (frame.startTime ?? 0))
        loafScript.push(script)
        loafRender.push(Math.max(0, frame.duration - script))
        for (const script of frame.scripts ?? []) {
          const invoker = script.invoker ?? script.invokerType ?? 'unknown'
          const key = `${script.name ?? 'anonymous'} @ ${invoker}`
          const entryKey = loafScripts.get(key) ?? { name: script.name ?? 'anonymous', invoker, totalMs: 0, calls: 0 }
          entryKey.totalMs += script.duration ?? 0
          entryKey.calls += 1
          loafScripts.set(key, entryKey)
        }
      }
    })
    loafObserver.observe({ type: 'long-animation-frame', buffered: true })
  } catch {
    loafObserver = null
  }
}

function loafSummary(): LoafSummary {
  const mean = (values: number[]): number => values.length === 0
    ? 0
    : values.reduce((sum, value) => sum + value, 0) / values.length
  return {
    frames: loafFrames.length,
    meanDurationMs: mean(loafFrames),
    maxDurationMs: loafFrames.length === 0 ? 0 : Math.max(...loafFrames),
    meanBlockingMs: mean(loafBlocking),
    meanScriptMs: mean(loafScript),
    meanRenderMs: mean(loafRender),
    scripts: [...loafScripts.values()]
      .sort((left, right) => right.totalMs - left.totalMs)
      .slice(0, 12),
  }
}

/** The reasoning body with the most text: the one that is streaming. */
function largestThinkBody(bodies: NodeListOf<Element>): Element | null {
  let largest: Element | null = null
  let longest = -1
  for (const body of bodies) {
    const length = body.textContent?.length ?? 0
    if (length > longest) {
      longest = length
      largest = body
    }
  }
  return largest
}

/** Every reasoning body the plugin renders. */
function bodies2(): Element[] {
  if (typeof document === 'undefined') return []
  return [...document.querySelectorAll('[class*="thinkBody"], [class*="think-body"]')]
}

function readStoredFlag(name: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage.getItem(`dsh-smooth-stream:${name}`)
  } catch {
    return null
  }
}

function writeStoredFlag(name: string, value: string): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(`dsh-smooth-stream:${name}`, value)
  } catch {
    // A storage failure just means the flag cannot be switched.
  }
}

export function resetHotPathCounters(): void {
  hotPathCounters.clear()
  resetLoaf()
}

export function resetLoaf(): void {
  loafFrames.length = 0
  loafBlocking.length = 0
  loafScript.length = 0
  loafRender.length = 0
  loafScripts.clear()
}


/**
 * Count the DOM reads that can force a synchronous layout.
 *
 * `scrollHeight`, `clientHeight` and `getBoundingClientRect()` are cheap
 * when the DOM is already clean and expensive when it is not: read after a
 * write, the browser has to re-run layout before it can answer. Counting them
 * per frame is the cheapest way to see that happening — a frame that reads
 * layout twenty times has a problem no frame-time average will explain.
 *
 * The patch keeps the original behaviour exactly; it only adds a counter.
 */
export interface DomReadCounts {
  scrollHeight: number
  clientHeight: number
  offsetHeight: number
  getBoundingClientRect: number
  rangeGetBoundingClientRect: number
  computedStyle: number
  total: number
}

const domReadCounts: DomReadCounts = {
  scrollHeight: 0,
  clientHeight: 0,
  offsetHeight: 0,
  getBoundingClientRect: 0,
  rangeGetBoundingClientRect: 0,
  computedStyle: 0,
  total: 0,
}

let domProbeInstalled = false

export function installDomReadProbe(): void {
  if (domProbeInstalled) return
  if (typeof Element === 'undefined') return
  domProbeInstalled = true
  const proto = Element.prototype
  const patchGetter = (name: 'scrollHeight' | 'clientHeight' | 'offsetHeight'): void => {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name)
    if (descriptor === undefined || descriptor.get === undefined) return
    Object.defineProperty(proto, name, {
      configurable: true,
      get(this: Element) {
        domReadCounts[name] += 1
        domReadCounts.total += 1
        return descriptor.get!.call(this)
      },
    })
  }
  patchGetter('scrollHeight')
  patchGetter('clientHeight')
  patchGetter('offsetHeight')

  const rectDescriptor = proto.getBoundingClientRect
  if (typeof rectDescriptor === 'function') {
    proto.getBoundingClientRect = function patched(this: Element) {
      domReadCounts.getBoundingClientRect += 1
      domReadCounts.total += 1
      return rectDescriptor.call(this)
    }
  }

  const rangeProto = typeof Range === 'undefined' ? undefined : Range.prototype
  const rangeRect = rangeProto?.getBoundingClientRect
  if (rangeProto !== undefined && typeof rangeRect === 'function') {
    rangeProto.getBoundingClientRect = function patched(this: Range) {
      domReadCounts.rangeGetBoundingClientRect += 1
      domReadCounts.total += 1
      return rangeRect.call(this)
    }
  }

  const styleDescriptor = Object.getOwnPropertyDescriptor(Window.prototype, 'getComputedStyle')
  if (styleDescriptor !== undefined && typeof styleDescriptor.value === 'function') {
    const original = styleDescriptor.value
    Object.defineProperty(Window.prototype, 'getComputedStyle', {
      configurable: true,
      writable: true,
      value(this: Window, ...args: unknown[]) {
        domReadCounts.computedStyle += 1
        domReadCounts.total += 1
        return original.apply(this, args as never)
      },
    })
  }
}

export function takeDomReadCounts(): DomReadCounts {
  const snapshot = { ...domReadCounts }
  domReadCounts.scrollHeight = 0
  domReadCounts.clientHeight = 0
  domReadCounts.offsetHeight = 0
  domReadCounts.getBoundingClientRect = 0
  domReadCounts.rangeGetBoundingClientRect = 0
  domReadCounts.computedStyle = 0
  domReadCounts.total = 0
  return snapshot
}

/**
 * The counters WITHOUT clearing them.
 *
 * The debug panel copies the snapshot on demand, and a copy must show what
 * the window actually did — not what the last reporter happened to consume.
 */
export function peekDomReadCounts(): DomReadCounts {
  return { ...domReadCounts }
}

function hotPathSnapshot(): Record<string, HotPathCounter> {
  const out: Record<string, HotPathCounter> = {}
  for (const [name, counter] of hotPathCounters) {
    out[name] = {
      calls: counter.calls,
      totalMs: counter.totalMs,
      maxMs: counter.maxMs,
    }
  }
  return out
}

function workSummary(values: Float64Array): { mean: number, p95: number, max: number } {
  if (workCount === 0) return { mean: 0, p95: 0, max: 0 }
  const sorted = Array.from(values.slice(0, workCount)).sort((left, right) => left - right)
  const total = sorted.reduce((sum, value) => sum + value, 0)
  return {
    mean: total / workCount,
    p95: sorted[Math.max(0, Math.ceil(workCount * 0.95) - 1)] ?? 0,
    max: sorted.at(-1) ?? 0,
  }
}

function resetMetrics(): void {
  frameCount = 0
  frameIndex = 0
  lastFrameTime = -Infinity
  workCount = 0
  workIndex = 0
  streamMetrics.clear()
  followMetrics.clear()
  lastMetricPublish = 0
}

function resetRuntime(): void {
  backgroundCollection = false
  actions = undefined
  resetMetrics()
  store.set({ ...INITIAL_STATE, metrics: EMPTY_METRICS })
}

function now(): number {
  return typeof performance === 'undefined' ? Date.now() : performance.now()
}

function sameTuning(left: StreamDebugTuning, right: StreamDebugTuning): boolean {
  return left.revealScale === right.revealScale
    && left.queuePressure === right.queuePressure
    && left.maxRevealCps === right.maxRevealCps
    && left.springStiffness === right.springStiffness
    && left.springDamping === right.springDamping
    && left.springMass === right.springMass
    && left.runwayPx === right.runwayPx
    && left.reserveResponseMs === right.reserveResponseMs
    && left.backpressureMinScale === right.backpressureMinScale
}

function currentMetrics(timestamp: number): DebugMetrics {
  let stream: StreamMetric | undefined
  for (const candidate of streamMetrics.values()) {
    if (stream === undefined || candidate.updatedAt > stream.updatedAt) stream = candidate
  }
  let follow: FollowMetric | undefined
  for (const candidate of followMetrics.values()) {
    if (follow === undefined || candidate.updatedAt > follow.updatedAt) follow = candidate
  }
  return {
    fps: store.getSnapshot().metrics.fps,
    frameMs: store.getSnapshot().metrics.frameMs,
    fpsDegraded: store.getSnapshot().metrics.fpsDegraded,
    streamActive: stream?.active ?? false,
    streamBacklog: stream?.backlog ?? 0,
    streamSpeedCps: stream?.speedCps ?? 0,
    streamTargetChars: stream?.targetChars ?? 0,
    streamDisplayedChars: stream?.displayedChars ?? 0,
    followActive: follow?.active ?? false,
    followLagPx: follow?.lagPx ?? 0,
    followVelocityPxPerSec: follow?.velocityPxPerSec ?? 0,
    followReservePx: follow?.reservePx ?? 0,
    followCapacityPx: follow?.capacityPx ?? 0,
    followRevealScale: follow?.revealScale ?? 1,
    followFollowing: follow?.following ?? false,
    followConstrained: follow?.constrained ?? false,
    followTerminalPhase: follow?.terminalPhase ?? 'live',
    followRunwayPx: follow?.runwayPx ?? 0,
    followTerminalBudgetPx: follow?.terminalBudgetPx ?? 0,
    followBaselineShiftPx: follow?.baselineShiftPx ?? 0,
    followAnchorDeltaPx: follow?.readingAnchorDeltaPx ?? null,
    followRemainingRevealChars: follow?.remainingRevealChars ?? 0,
    scrollTop: follow?.scrollTop ?? null,
    scrollHeight: follow?.scrollHeight ?? null,
    clientHeight: follow?.clientHeight ?? null,
    lastUpdatedMs: timestamp,
  }
}

function publishMetrics(force = false): void {
  const timestamp = now()
  if (!force && timestamp - lastMetricPublish < 80) return
  lastMetricPublish = timestamp
  store.set({ ...store.getSnapshot(), metrics: currentMetrics(timestamp) })
}

export const debugRuntime = {
  store,

  getSnapshot(): DebugRuntimeState {
    return store.getSnapshot()
  },

  subscribe(listener: () => void): () => void {
    return store.subscribe(listener)
  },

  /** Whether hot-path instrumentation should do any work. */
  isEnabled(): boolean {
    const snapshot = store.getSnapshot()
    return snapshot.collecting ?? snapshot.enabled
  },

  tuning(): StreamDebugTuning {
    return store.getSnapshot().tuning
  },

  /** Background collection does not apply the optional panel's tuning values. */
  activeTuning(): StreamDebugTuning {
    return store.getSnapshot().enabled ? store.getSnapshot().tuning : DEFAULT_STREAM_DEBUG_TUNING
  },

  bindSettings(nextActions: DebugSettingsActions | undefined): () => void {
    actions = nextActions
    return () => {
      if (actions !== nextActions) return
      resetRuntime()
    }
  },

  syncSettings(input: {
    available?: boolean
    collecting?: boolean
    enabled: boolean
    writable: boolean
    dirty: boolean
    status: DebugRuntimeState['status']
    tuning?: StreamDebugTuning
  }): void {
    const current = store.getSnapshot()
    // Callers predating the Host capability flag are local diagnostics tests
    // and renderer probes; preserve their enabled behavior unless the wiring
    // explicitly reports that the RPC is unavailable.
    const available = input.available ?? true
    const enabled = available && input.enabled
    backgroundCollection = input.collecting ?? false
    const collecting = enabled || backgroundCollection
    const collectionChanged = (current.collecting ?? current.enabled) !== collecting
    if (collectionChanged) resetMetrics()
    // The layout-forcing-read counter only makes sense while something is
    // collecting, and the probe patches DOM accessors — so it is installed
    // exactly when collection starts, and the counters reset with it.
    if (collecting) {
      installDomReadProbe()
      installLoafObserver()
    }
    const tuning = input.tuning === undefined
      ? current.tuning
      : { ...DEFAULT_STREAM_DEBUG_TUNING, ...input.tuning }
    if (
      current.available === available
      && current.enabled === enabled
      && current.collecting === collecting
      && current.writable === input.writable
      && current.dirty === input.dirty
      && current.status === input.status
      && sameTuning(current.tuning, tuning)
    ) return
    store.set({
      ...current,
      available,
      enabled,
      collecting,
      writable: input.writable,
      dirty: input.dirty,
      status: input.status,
      tuning,
      metrics: collectionChanged || !collecting ? EMPTY_METRICS : current.metrics,
    })
  },

  edit(patch: DebugSettingsPatch): void {
    const current = store.getSnapshot()
    const enabled = patch.debugEnabled ?? current.enabled
    const collecting = enabled || backgroundCollection
    const collectionChanged = (current.collecting ?? current.enabled) !== collecting
    if (collectionChanged) resetMetrics()
    const tuning = patch.debugTuning === undefined
      ? current.tuning
      : { ...current.tuning, ...patch.debugTuning }
    store.set({
      ...current,
      enabled,
      collecting,
      dirty: true,
      tuning,
      metrics: collectionChanged || !collecting ? EMPTY_METRICS : current.metrics,
    })
    actions?.edit({
      ...(patch.debugEnabled === undefined ? {} : { debugEnabled: patch.debugEnabled }),
      ...(patch.debugTuning === undefined ? {} : { debugTuning: tuning }),
    })
  },

  save(): void {
    actions?.save()
  },

  discard(): void {
    actions?.discard()
  },

  reset(): void {
    this.edit({ debugTuning: { ...DEFAULT_STREAM_DEBUG_TUNING } })
  },

  reportStream(id: string, metric: Omit<StreamMetric, 'updatedAt'> | null): void {
    if (!this.isEnabled()) return
    if (metric === null) streamMetrics.delete(id)
    else streamMetrics.set(id, { ...metric, updatedAt: now() })
    publishMetrics(metric === null)
  },

  reportFollow(port: HTMLElement, metric: Omit<FollowMetric, 'updatedAt'> | null): void {
    if (!this.isEnabled()) return
    if (metric === null) followMetrics.delete(port)
    else followMetrics.set(port, { ...metric, updatedAt: now() })
    publishMetrics(metric === null)
  },

  reportFrame(frameMs: number, timestamp: number): void {
    if (!this.isEnabled() || !Number.isFinite(frameMs) || !Number.isFinite(timestamp)
      || frameMs <= 0 || timestamp <= lastFrameTime) return
    frameTimes[frameIndex] = timestamp
    frameDeltas[frameIndex] = frameMs
    frameIndex = (frameIndex + 1) % FRAME_HISTORY_SIZE
    frameCount = Math.min(frameCount + 1, FRAME_HISTORY_SIZE)
    lastFrameTime = timestamp
  },

  /**
   * Record one frame of the shared clock's work. Always sampled, not only for
   * slow frames: the distribution is what tells a layout-bound frame from a
   * style-bound one.
   */
  recordFrameWork(readMs: number, simulateMs: number, writeMs: number, tasks: number): void {
    if (!this.isEnabled()) return
    workReadMs[workIndex] = readMs
    workSimulateMs[workIndex] = simulateMs
    workWriteMs[workIndex] = writeMs
    workTasks[workIndex] = tasks
    workLayoutMs[workIndex] = 0
    workIndex = (workIndex + 1) % WORK_HISTORY_SIZE
    workCount = Math.min(workCount + 1, WORK_HISTORY_SIZE)
    // Publish to the panel on the same throttle the other metrics use, so the
    // panel itself never becomes a per-frame cost.
    publishMetrics()
  },

  /** The browser's layout cost for the current DOM, measured by forcing it. */
  recordLayoutCost(durationMs: number): void {
    if (!this.isEnabled()) return
    workLayoutMs[workIndex] = durationMs
  },

  /** The current frame-work summary, for the debug panel. */
  frameWorkSummary(): FrameWorkSummary {
    const read = workSummary(workReadMs)
    const simulate = workSummary(workSimulateMs)
    const write = workSummary(workWriteMs)
    const tasks = workSummary(workTasks)
    return {
      samples: workCount,
      readMs: read.mean,
      simulateMs: simulate.mean,
      writeMs: write.mean,
      tasks: tasks.mean,
      layoutMs: workSummary(workLayoutMs).mean,
    }
  },

  diagnosticsSnapshot() {
    const state = store.getSnapshot()
    const frames = Array.from({ length: frameCount }, (_, index) => {
      const slot = (frameIndex - frameCount + index + FRAME_HISTORY_SIZE) % FRAME_HISTORY_SIZE
      return { atMs: frameTimes[slot]!, frameMs: frameDeltas[slot]! }
    })
    const sorted = frames.map(frame => frame.frameMs).sort((left, right) => left - right)
    const meanMs = frames.reduce((sum, frame) => sum + frame.frameMs, 0) / (frameCount || 1)
    return {
      collecting: state.collecting ?? state.enabled,
      panelVisible: state.enabled,
      metrics: { ...state.metrics },
      frames,
      summary: {
        samples: frameCount,
        meanFps: frameCount === 0 ? null : 1000 / meanMs,
        p95FrameMs: sorted[Math.max(0, Math.ceil(frameCount * 0.95) - 1)] ?? null,
        maxFrameMs: sorted.at(-1) ?? null,
      },
      frameWork: {
        samples: workCount,
        readMs: workSummary(workReadMs),
        simulateMs: workSummary(workSimulateMs),
        writeMs: workSummary(workWriteMs),
        tasks: workSummary(workTasks),
        layoutMs: workSummary(workLayoutMs),
      },
      hotPath: hotPathSnapshot(),
      domReads: peekDomReadCounts(),
      loaf: loafSummary(),
    }
  },

  exposeDiagnostics(target: object = globalThis): () => void {
    const key = '__DSH_SMOOTH_STREAM_DIAGNOSTICS__'
    const previous = Object.getOwnPropertyDescriptor(target, key)
    const probe = Object.freeze({
      snapshot: () => this.diagnosticsSnapshot(),
      /**
       * Flip a runtime experiment without a rebuild.
       *
       * The body-renderer A/B needs the flag set from INSIDE the renderer —
       * localStorage of a page the host owns — so the switch is exposed here
       * and the caller reaches it through the same diagnostics object.
       */
      setFlag: (name: string, value: string) => {
        try {
          if (typeof localStorage === 'undefined') return false
          localStorage.setItem(`dsh-smooth-stream:${name}`, value)
          return true
        } catch {
          return false
        }
      },
    })
    Object.defineProperty(target, key, { configurable: true, value: probe })
    return () => {
      if (Reflect.get(target, key) !== probe) return
      if (previous === undefined) Reflect.deleteProperty(target, key)
      else Object.defineProperty(target, key, previous)
    }
  },

  /**
   * Keep the beacon alive across plugin reloads.
   *
   * A hot reload replaces the module, so a timer started by the old instance
   * is gone. The beacon therefore stores its own state on the global object
   * and restarts itself when a new instance takes over — the measurement
   * survives a rebuild without anyone having to touch the window.
   */
  ensureBeacon(url: string, intervalMs = 1000): () => void {
    const key = '__DSH_SMOOTH_STREAM_BEACON__'
    const global = globalThis as Record<string, unknown>
    const previous = global[key] as { url: string, intervalMs: number } | undefined
    global[key] = { url, intervalMs }
    const stop = this.startBeacon(url, intervalMs)
    return () => {
      stop()
      if (previous === undefined) Reflect.deleteProperty(global, key)
      else global[key] = previous
    }
  },

  /**
   * Apply runtime switches published by the collector.
   *
   * Only `ownBody` is honoured today: it decides whether the Host's own
   * reasoning renderer or the plugin's incremental one draws the body, which
   * is the A/B that says where the frame budget goes.
   */
  async pollRemoteFlags(beaconUrl: string): Promise<void> {
    if (typeof fetch === 'undefined') return
    try {
      const base = beaconUrl.replace(/\/beacon$/, '')
      const response = await fetch(`${base}/flag`, { cache: 'no-store' })
      if (!response.ok) return
      const flags = (await response.json()) as Record<string, string>
      if (flags.bodyRenderer !== undefined) {
        const current = readStoredFlag('bodyRenderer')
        if (current !== flags.bodyRenderer) {
          writeStoredFlag('bodyRenderer', flags.bodyRenderer)
          // The choice changes which component draws the body, so the
          // renderer has to be told to redraw it.
          location.reload()
        }
      }
    } catch {
      // A missing collector must never disturb the renderer.
    }
  },

  /**
   * A signature of what is actually on screen.
   *
   * The plugin can be installed while the Host draws the reasoning body with
   * its own renderer. Then the plugin's own counters stay frozen and the
   * frame drop belongs to a renderer the plugin does not own. This names the
   * renderer so the measurement is about the thing that is really painting.
   */
  domSignature(): Record<string, unknown> {
    if (typeof document === 'undefined') return {}
    const think = document.querySelector('[data-variant="think"]')
    const bodies = document.querySelectorAll('[class*="thinkBody"], [class*="think-body"]')
    const chunks = document.querySelectorAll('[data-thinking-chunk]')
    const styleOf = (element: Element | null): Record<string, unknown> => {
      if (element === null) return {}
      const computed = getComputedStyle(element)
      return {
        maxHeight: computed.maxHeight,
        overflowY: computed.overflowY,
        contain: computed.contain,
        maskImage: computed.maskImage === 'none' ? 'none' : 'set',
        position: computed.position,
        height: Math.round(element.getBoundingClientRect().height),
        scrollHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
      }
    }
    return {
      thinkVariants: document.querySelectorAll('[data-variant="think"]').length,
      thinkBodyElements: bodies.length,
      pluginChunkSpans: chunks.length,
      pluginFollowRoots: document.querySelectorAll('[data-follow-owned]').length,
      disclosureContents: document.querySelectorAll('[data-disclosure-content]').length,
      thinkStyle: styleOf(think),
      bodyStyle: styleOf(bodies.length > 0 ? bodies[0] ?? null : null),
      revealCandidates: document.querySelectorAll('[data-follow-owned], .follow').length,
      // The scale of the conversation is the first thing to look at: every
      // collapsed body stays MOUNTED (the disclosure keeps its children and
      // animates a grid track), so a long conversation keeps every reasoning
      // body in the document, laid out, forever.
      totalNodes: document.querySelectorAll('*').length,
      totalTextChars: (document.body.textContent ?? '').length,
      // How many elements a collapsed reasoning body still costs. A long
      // conversation keeps one of these per block, and React reconciles
      // every one of them on every commit.
      collapsedBodyNodes: (() => {
        let total = 0
        let bodies = 0
        for (const body of bodies2()) {
          if (body.getBoundingClientRect().height > 0) continue
          bodies += 1
          total += body.querySelectorAll('*').length
        }
        return { bodies, elements: total }
      })(),
      visibleThinkBodies: (() => {
        let count = 0
        for (const body of bodies) {
          const rect = body.getBoundingClientRect()
          if (rect.height > 0) count += 1
        }
        return count
      })(),
      // How big is the tree the Host's reasoning renderer builds? A markdown
      // body of tens of thousands of characters can be a thousand React
      // elements, and re-reconciling that tree on every reveal commit is a
      // very different cost from re-laying-out a handful of text nodes.
      // The LIVE body is the longest one — history keeps its own copies.
      thinkBodyChildCount: largestThinkBody(bodies)?.childElementCount ?? 0,
      thinkBodyTextLen: largestThinkBody(bodies)?.textContent?.length ?? 0,
    }
  },

  /**
   * Stream the live snapshot to a local collector.
   *
   * The renderer cannot write files, so the report leaves through
   * `sendBeacon` to a collector on the same machine. This is how the real
   * desktop app is measured: the headless harnesses cannot reproduce the
   * user's frame budget, and guessing from them is how the wrong layer gets
   * blamed.
   */
  startBeacon(url: string, intervalMs = 1000): () => void {
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return () => {}
    installDomReadProbe()
    const timer = setInterval(() => {
      // Pull runtime switches from the same collector. The renderer cannot be
      // reached from outside, so the collector is the control channel: it can
      // flip a flag in a running window without a rebuild.
      void this.pollRemoteFlags(url)
      const snapshot = this.diagnosticsSnapshot()
      const body = JSON.stringify({
        at: Date.now(),
        summary: snapshot.summary,
        frameWork: snapshot.frameWork,
        hotPath: snapshot.hotPath,
        domReads: takeDomReadCounts(),
        dom: this.domSignature(),
        loaf: loafSummary(),
        metrics: snapshot.metrics,
      })
      try {
        // `text/plain` is CORS-safelisted, so the beacon needs no preflight —
        // and a preflight would fail anyway, because `sendBeacon` cannot
        // perform one. A JSON content type would silently drop every report.
        navigator.sendBeacon(url, new Blob([body], { type: 'text/plain;charset=UTF-8' }))
      } catch {
        // A blocked beacon must never break the renderer.
      }
    }, intervalMs)
    return () => { clearInterval(timer) }
  },

  reportFps(fps: number, frameMs: number, degraded: boolean): void {
    if (!this.isEnabled()) return
    const current = store.getSnapshot()
    store.set({
      ...current,
      metrics: { ...current.metrics, fps, frameMs, fpsDegraded: degraded, lastUpdatedMs: now() },
    })
  },

  clearFps(): void {
    if (!this.isEnabled()) return
    const current = store.getSnapshot()
    store.set({
      ...current,
      metrics: {
        ...current.metrics,
        fps: null,
        frameMs: null,
        fpsDegraded: false,
        lastUpdatedMs: now(),
      },
    })
  },

  panelFace(): DebugPanelFace {
    return {
      hooks: { debugRuntime: store },
      edit: patch => { this.edit(patch) },
      save: () => { this.save() },
      discard: () => { this.discard() },
      reset: () => { this.reset() },
    }
  },

  resetRuntime(): void {
    resetRuntime()
  },
}
