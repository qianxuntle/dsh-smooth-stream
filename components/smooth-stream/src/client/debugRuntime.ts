/**
 * 浏览器侧共享的诊断状态。
 *
 * 持久化由设置卡片负责。本模块是渲染器与聊天侧面板共用的实时桥接：
 * 渲染器循环发布测量数据，面板编辑则通过设置卡片控制器暂存。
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
   * 终端跟随阶段。`terminal-drain`（生产者已停止，揭示队列仍欠文本）与
   * `host-cascade`（宿主切换状态、折叠 Think、挂载尾部）需要相反的修正，
   * 因此必须在面板中可区分，而不能从 `followActive` 推断。
   */
  followTerminalPhase: FollowTerminalPhase
  /** 当前写入 DOM 的、由插件自行管理的物理底部边距。 */
  followRunwayPx: number
  /** 终端阶段可支配的预算，受 runway 上限约束。 */
  followTerminalBudgetPx: number
  /** `runwayPx - visibleReserve`：真正转化为可见位移的那一项。 */
  followBaselineShiftPx: number
  /** 本帧屏幕空间中的阅读锚点增量（无法测量时为 null）。 */
  followAnchorDeltaPx: number | null
  /** 生产者停止后，平滑器仍欠的揭示字符数。 */
  followRemainingRevealChars: number
  scrollTop: number | null
  scrollHeight: number | null
  clientHeight: number | null
  lastUpdatedMs: number | null
}

export type FollowTerminalPhase = 'live' | 'terminal-drain' | 'host-cascade' | 'natural'

/**
 * 免分配地读取最新的 stream 指标。跟随器每帧轮询它，以了解生产者是否已停止
 * 而揭示工作仍有剩余；若用 `getSnapshot()`，仅为了回答一个布尔值，每帧都要
 * 新分配一个 state 对象。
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
  /** 面板停用时，采集仍可保持活动。 */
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
   * 生产者（模型流）已停止，即使揭示队列仍欠字符。跟随器正需要这一位来区分
   * `terminal-drain` 与实时流式输出，而它无法仅从 `backlog > 0` 推导出来。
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
 * 共享时钟的每帧工作量，按三个阶段拆分。
 *
 * 时钟在同一帧内完成读取、模拟与写入，所以只有这里能说明慢帧的时间到底花在
 * 哪里：花在 READS 上的帧，是在为引擎写入之后才测量的几何数据买单；花在
 * WRITES 上的帧，则是在为样式抖动买单。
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
 * 同样的拆分，发布给调试面板。
 *
 * 面板是用户已经打开在对话旁边的那个界面，把帧预算放在这里，意味着
 * “帧的时间花到哪里去了”这个问题无需打开 profiler 就能得到回答。
 */
export interface FrameWorkSummary {
  samples: number
  readMs: number
  simulateMs: number
  writeMs: number
  tasks: number
  /** 浏览器为当前 DOM 自身付出的 layout 成本，按帧计。 */
  layoutMs: number
}

/**
 * 具名热路径计数器。
 *
 * 它们无需 profiler 就能回答“引擎的哪一部分开销大”：每个埋点上报自己被运行
 * 的次数与耗时，快照则暴露汇总值。CALLS 高但 MS 很低的计数器只是噪声；MS 高
 * 的那个才是成本所在。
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
 * Long Animation Frame 统计。
 *
 * Chromium 会上报每个运行超长的帧，包含花在 scripting、style 和 layout 上的
 * 时间，以及——关键之处——花在强制 style 与 layout 上的时间：即因为刚有写入
 * 弄脏了 DOM，某个读取不得不等待 layout。正是这个数字区分了“帧只是忙”与
 * “因为读取跟在写入之后，帧重新跑了一遍 layout”，而这两者对应两种截然不同
 * 的修复方式。
 */
export interface LoafSummary {
  frames: number
  meanDurationMs: number
  maxDurationMs: number
  meanBlockingMs: number
  /**
   * 帧在渲染开始前花费的平均时间——即 script。
   * 其余部分是浏览器自身的 style、layout 与 paint。
   */
  meanScriptMs: number
  meanRenderMs: number
  /** 长帧内部的 script invoker，按总耗时排列。 */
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
        // `renderStart` 标记浏览器离开 script 阶段并开始渲染的时刻。它与帧起点
        // 之间的间隔就是 script 时间；其后的全部时间属于浏览器的 style、layout
        // 与 paint。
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

/** 文本最多的推理正文：即正在流式输出的那个。 */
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

/** 插件渲染的每一个推理正文。 */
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
    // 存储失败只意味着该开关无法切换。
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
 * 统计可能强制触发同步 layout 的 DOM 读取。
 *
 * `scrollHeight`、`clientHeight` 与 `getBoundingClientRect()` 在 DOM 干净时
 * 很廉价，在 DOM 脏时则很昂贵：若读取跟在写入之后，浏览器必须先重跑 layout
 * 才能作答。逐帧统计是察觉此事最廉价的方式——一个帧读取 layout 二十次，
 * 这个问题任何帧时间均值都解释不了。
 *
 * 该补丁完全保持原有行为；它只是新增了一个计数器。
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
 * 只读取计数器，不清零。
 *
 * 调试面板按需复制快照，而副本必须展示该窗口实际做了什么——而不是上一个上报者
 * 恰好消费掉了什么。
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

  /** 热路径埋点是否应做任何工作。 */
  isEnabled(): boolean {
    const snapshot = store.getSnapshot()
    return snapshot.collecting ?? snapshot.enabled
  },

  tuning(): StreamDebugTuning {
    return store.getSnapshot().tuning
  },

  /** 后台采集不应用可选面板的 tuning 取值。 */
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
    // 早于 Host 能力标志的调用方是本地诊断测试与渲染器探针；除非接线层明确
    // 上报 RPC 不可用，否则保留它们原有的 enabled 行为。
    const available = input.available ?? true
    const enabled = available && input.enabled
    backgroundCollection = input.collecting ?? false
    const collecting = enabled || backgroundCollection
    const collectionChanged = (current.collecting ?? current.enabled) !== collecting
    if (collectionChanged) resetMetrics()
    // layout 强制读取计数器只在有采集进行时才有意义，而探针会 patch DOM
    // 访问器——因此它恰好在采集开始时安装，计数器也随之重置。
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
   * 记录共享时钟一帧的工作量。始终采样，而不只是慢帧：正是分布才能区分
   * 受 layout 制约的帧与受 style 制约的帧。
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
    // 按与其他指标相同的节流节奏发布给面板，这样面板本身永远不会变成每帧成本。
    publishMetrics()
  },

  /** 浏览器为当前 DOM 付出的 layout 成本，通过强制触发来测量。 */
  recordLayoutCost(durationMs: number): void {
    if (!this.isEnabled()) return
    workLayoutMs[workIndex] = durationMs
  },

  /** 当前的 frame-work 汇总，供调试面板使用。 */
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
       * 无需重新构建即可翻转某个运行时实验开关。
       *
       * 正文渲染器的 A/B 需要从渲染器内部设置该标志——即宿主所拥有页面的
       * localStorage——因此开关在此暴露，调用方通过同一个诊断对象访问它。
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
   * 让 beacon 在插件重载后继续存活。
   *
   * 热重载会替换模块，因此旧实例启动的定时器随之消失。于是 beacon 把自身状态
   * 存放在全局对象上，并在新实例接管时自行重启——测量因此无需任何人触碰窗口
   * 就能在一次重建后延续。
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
   * 应用采集器发布的运行时开关。
   *
   * 目前只采用 `ownBody`：它决定由宿主自己的推理渲染器还是插件的增量渲染器
   * 绘制正文，而正是这个 A/B 能说明帧预算流向了哪里。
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
          // 该选择决定了由哪个组件绘制正文，因此必须告知渲染器重绘。
          location.reload()
        }
      }
    } catch {
      // 采集器缺失绝不能干扰渲染器。
    }
  },

  /**
   * 屏幕上实际内容的签名。
   *
   * 插件可能已经安装，而宿主仍用自己的渲染器绘制推理正文。此时插件自身的
   * 计数器保持冻结，掉帧则属于插件并不拥有的渲染器。此处标明渲染器，好让
   * 测量针对真正在绘制的那个对象。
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
      // 对话的规模是首先要看的东西：每个折叠的正文仍然保持 MOUNTED（disclosure
      // 保留其子节点并为一条 grid track 播放动画），因此一段长对话会把每一个
      // 推理正文永久保留在文档中并参与 layout。
      totalNodes: document.querySelectorAll('*').length,
      totalTextChars: (document.body.textContent ?? '').length,
      // 一个折叠的推理正文仍要占用多少元素。长对话里每个块都保留着一个，而
      // React 每次 commit 都会协调它们每一个。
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
      // 宿主的推理渲染器构建的树有多大？数万字符的 markdown 正文可能是一千个
      // React 元素，而每次揭示 commit 都重新协调这棵树，与为少量文本节点重新
      // 做 layout 是完全不同的成本。
      // LIVE 正文是最长的那个——历史保留着自己的副本。
      thinkBodyChildCount: largestThinkBody(bodies)?.childElementCount ?? 0,
      thinkBodyTextLen: largestThinkBody(bodies)?.textContent?.length ?? 0,
    }
  },

  /**
   * 把实时快照流式发送到本地采集器。
   *
   * 渲染器无法写文件，因此报告通过 `sendBeacon` 发往同一台机器上的采集器。
   * 真实的桌面应用就是这样被测量的：无头测试环境无法复现用户的帧预算，靠它们
   * 去猜，正是把责任归到错误层的原因。
   */
  startBeacon(url: string, intervalMs = 1000): () => void {
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return () => {}
    installDomReadProbe()
    const timer = setInterval(() => {
      // 从同一个采集器拉取运行时开关。渲染器无法从外部被触达，因此采集器就是
      // 控制通道：它可以在不重建的情况下翻转运行中窗口里的某个标志。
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
        // `text/plain` 属于 CORS 安全列出的类型，因此 beacon 无需预检——
        // 而预检本来也会失败，因为 `sendBeacon` 无法执行预检。若使用 JSON
        // content type，每一份报告都会被静默丢弃。
        navigator.sendBeacon(url, new Blob([body], { type: 'text/plain;charset=UTF-8' }))
      } catch {
        // 被拦截的 beacon 绝不能弄坏渲染器。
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
