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

function resetMetrics(): void {
  frameCount = 0
  frameIndex = 0
  lastFrameTime = -Infinity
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
    }
  },

  exposeDiagnostics(target: object = globalThis): () => void {
    const key = '__DSH_SMOOTH_STREAM_DIAGNOSTICS__'
    const previous = Object.getOwnPropertyDescriptor(target, key)
    const probe = Object.freeze({ snapshot: () => this.diagnosticsSnapshot() })
    Object.defineProperty(target, key, { configurable: true, value: probe })
    return () => {
      if (Reflect.get(target, key) !== probe) return
      if (previous === undefined) Reflect.deleteProperty(target, key)
      else Object.defineProperty(target, key, previous)
    }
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
