/**
 * Long-transcript performance harness page.
 *
 * Reproduces the reported defect — "after a conversation gets long the DSH page
 * drops frames severely; switching conversations and back restores FPS" — on a
 * page that mirrors the REAL harness DOM shape (verified fact: the host has NO
 * `[data-chat-transcript]` element):
 *
 *   div[data-conversation-scroll]           scrollport, fixed 800px, overflow-y auto
 *     div[data-chat-flow]                   display:flex; flex-direction:column; gap:16px
 *       div[data-chat-anchor-key="turn-i"]  N history rows, DIRECT flow children
 *       div[role="status"]                  trailing turn-status row (direct child)
 *     div[data-composer-seat]               sticky seat at the port bottom
 *
 * The last assistant row renders the plugin's REAL components: `FollowHost`
 * wraps content driven by `useSmoothStreamContent`, and every reveal commit
 * calls `notifyFollowCommit(...)` exactly like `repro/stress-120fps.tsx`.
 *
 * The two suspects under measurement are:
 *   (a) per-frame engine work that scales with the number of conversation rows,
 *   (b) a completion "settle" rAF loop that keeps running after the reply ends,
 *       paying that O(rows) work every frame forever.
 *
 * Page API (see `scripts/measure-long-transcript.mjs`):
 *   window.__perfMount(rowCount)            full React unmount + remount, then
 *                                           a baseline idle census at 1s..2s
 *   window.__perfStream({ cps, durationMs })stream into the last assistant row,
 *                                           stop the producer after durationMs
 *   window.__perfStats()                    frame windows + DOM diagnostics
 *   window.__perfWait('mount' | 'after')    resolve when a measurement window closed
 *
 * `__perfStats()` returns the raw frame-delta arrays (`streamFrames`,
 * `afterFrames`, `baselineFrames`, `lateFrames`) plus `rafPerSecondAfter`
 * (2s..3s after completion), `rafPerSecondLate` (6s..7s) and
 * `rafAfterTimeline` (engine callbacks per second, 0s..7s).
 *
 * Windows (all measured from the reference event):
 *   baseline frames + rAF census   1000ms..2000ms after mount
 *   stream frames                  stream start .. producer complete
 *   after frames                   producer complete .. +4000ms
 *   after rAF census               producer complete +2000ms .. +3000ms
 *   late frames + rAF census       producer complete +6000ms .. +7000ms
 *   rAF timeline                   one census per second, 0s..7s after complete
 *
 * The `late` window (and the tail of the timeline) is the idle-spin evidence: by
 * then the completion cascade (240ms quiet window, 1.5s runway retire) is long
 * over, so any rAF callback still executing there is a loop that never
 * terminated. Every census also breaks the callbacks down by FUNCTION NAME
 * (`settleFrame`, `frame`, `tick`), which is what identifies the suspect loop.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { FollowHost } from '../components/smooth-stream/src/client/FollowHost.tsx'
import { notifyFollowCommit } from '../components/smooth-stream/src/client/teleprompterGlide.ts'
import { useSmoothStreamContent } from '../components/smooth-stream/src/client/useSmoothStreamContent.ts'
import styles from './perf-long-transcript.module.css'

/* ------------------------------------------------------------------ config */

/** Rows mounted on load so a human opening the page sees a real transcript. */
const DEFAULT_ROWS = 20
/** Producer defaults for `window.__perfStream`. */
const DEFAULT_CPS = 600
const DEFAULT_DURATION_MS = 2000
/**
 * The producer is cut by DURATION, never by running out of text, so the reply
 * always ends with a live backlog that the completion drain has to flush.
 */
const PRODUCER_OVERSHOOT = 1.3
const PRODUCER_TICK_MS = 1000 / 30

/** Baseline idle census, measured after a fresh mount. */
const BASELINE_WINDOW_START_MS = 1000
const BASELINE_WINDOW_MS = 1000
/** Frame-delta window covering the completion handoff. */
const AFTER_WINDOW_MS = 4000
/** rAF-callback census measured ~2s after producer completion. */
const RAF_WINDOW_START_MS = 2000
const RAF_WINDOW_MS = 1000
/** Late census: proves whether a settle loop is STILL spinning long after. */
const LATE_WINDOW_START_MS = 6000
const LATE_WINDOW_MS = 1000
/** One census per second of the completion tail (0s..7s after completion). */
const TIMELINE_STEP_MS = RAF_WINDOW_MS
const TIMELINE_WINDOWS = 7
/**
 * A window's close callback and its gate timer can share an expiry, and the
 * gate was armed first, so the gate would win and a stats read could race the
 * census assignment. Gates resolve this much later than the last window closes.
 */
const GATE_MARGIN_MS = 64

/* ------------------------------------------------------------------ corpus */

/** Realistic multi-paragraph reply prose, ~180-260 chars per paragraph. */
const PARAGRAPHS: readonly string[] = [
  'The write path is append-only, so a chunk that lands mid-frame can only grow the tail. Everything above it keeps its offset, which is why the reading anchor does not move when a paragraph wraps.',
  'Backpressure is the part people get wrong. If you reveal at the arrival rate you inherit the provider cadence, and a burst of eight chunks in one macrotask becomes eight layout passes in one frame.',
  'The queue keeps a float debt across frames. Rounding down every frame at a low reveal speed would otherwise emit nothing for two frames and then a cluster, which reads as a stutter even though no frame was actually late.',
  'Compositor transforms are the cheap half of the fix: the scrollport stays pinned at the floor while the written rows carry an equal translate, so the visible text never jumps by a line height when a wrap lands.',
  'A completion cascade is a different animal. The host swaps its status row, collapses the reasoning disclosure and mounts the metrics tail, each a same-frame layout shrink under a pinned floor.',
  'Once the reply is finished the drain has to flush the remaining backlog without re-entering live back pressure, or the last sentence types itself out at the arrival pace and the reader waits on a stream that already ended.',
  'Measuring this honestly needs the real DOM contract: the scrollport attribute, the flex flow, the anchored rows, the trailing status row and the sticky composer seat that bounds paint room below the last surface.',
  'Synthetic benches that skip the flow contract measure a different engine. They miss the surface walk, the paint ceiling probe and the runway accounting that together decide whether a long conversation stays smooth.',
  'Frame deltas are the honest signal. An average hides a single 120ms stall, and a stall at the exact frame a wrap lands is the difference between a smooth scroll and a visible hop.',
  'Every rAF callback that survives completion has to be accounted for. A settle loop that never meets its quiet window is invisible in a screenshot and obvious in a callback census.',
]

function paragraphsFrom(start: number, count: number): string {
  const parts: string[] = []
  for (let step = 0; step < count; step += 1) {
    const paragraph = PARAGRAPHS[(start * 3 + step * 5) % PARAGRAPHS.length]
    if (paragraph !== undefined) parts.push(paragraph)
  }
  return parts.join('\n\n')
}

/** Deterministic 600-1500 char multi-paragraph row text (layout-realistic). */
function historyRowText(index: number, kind: 'user' | 'assistant'): string {
  const min = 600
  const max = 1500
  const offset = kind === 'user' ? 41 : 0
  const target = min + ((index * 137 + offset) % (max - min))
  const full = paragraphsFrom(index, 8)
  if (full.length <= target) return full
  const cut = full.slice(0, target)
  const lastBreak = cut.lastIndexOf('\n\n')
  return lastBreak > min ? cut.slice(0, lastBreak) : cut
}

function buildReply(chars: number): string {
  const target = Math.max(1, chars)
  let text = ''
  let index = 0
  while (text.length < target) {
    const paragraph = PARAGRAPHS[index % PARAGRAPHS.length]
    if (paragraph === undefined) break
    text = text.length === 0 ? paragraph : `${text}\n\n${paragraph}`
    index += 1
  }
  return text
}

/* ------------------------------------------------------ rAF instrumentation */

type FrameOrigin =
  | 'recorder'
  | 'settleFrame'
  | 'glideFrame'
  | 'revealTick'
  | 'anonymous'

interface TaggedFrameCallback extends FrameRequestCallback {
  __perfOrigin?: FrameOrigin
}

/**
 * Name-keyed origin buckets. esbuild bundles every module into one file, so a
 * stack trace no longer names the SOURCE file — but identifier names survive
 * (no minification), and a self-rescheduling loop re-registers the very same
 * function object, so its name is a reliable label:
 *   `settleFrame`  the completion settle loop in teleprompterGlide
 *   `frame`        the active follow loop in teleprompterGlide
 *   `tick`         the reveal loop in useSmoothStreamContent
 */
const NAMED_FRAME_ORIGINS: Record<string, FrameOrigin> = {
  settleFrame: 'settleFrame',
  frame: 'glideFrame',
  tick: 'revealTick',
}

interface FrameCallbackCensus {
  windowMs: number
  total: number
  byOrigin: Record<string, number>
  byName: Record<string, number>
  /** Executed-callback wall time in ms, so a frame can be attributed. */
  msByOrigin: Record<string, number>
  msByName: Record<string, number>
}

/** One per-second census of the completion tail. */
interface PerfTimelineEntry {
  startMs: number
  windowMs: number
  total: number
  engine: number
  byName: Record<string, number>
  byOrigin: Record<string, number>
}

interface CensusAccumulator {
  total: number
  byOrigin: Map<string, number>
  byName: Map<string, number>
  msByOrigin: Map<string, number>
  msByName: Map<string, number>
}

let activeCensus: CensusAccumulator | null = null
const frameOrigins = new WeakMap<FrameRequestCallback, string>()

/** Stack-based classification for ANONYMOUS callbacks (cached per function). */
function classifyFrameCallback(callback: TaggedFrameCallback): string {
  const tagged = callback.__perfOrigin
  if (tagged !== undefined) return tagged
  const named = NAMED_FRAME_ORIGINS[callback.name]
  if (named !== undefined) return named
  // Never cache `anonymous` from a window that was not counting: the callback
  // may be registered inside the census window later with a useful stack.
  if (activeCensus === null) return 'anonymous'
  const cached = frameOrigins.get(callback)
  if (cached !== undefined) return cached
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 8
  const stack = new Error().stack ?? ''
  Error.stackTraceLimit = limit
  const inferred = stack.includes('settleFrame')
    ? 'settleFrame'
    : stack.includes('useSmoothStreamContent')
      ? 'revealTick'
      : stack.includes('teleprompterGlide') || stack.includes('at frame ')
        ? 'glideFrame'
        : 'anonymous'
  frameOrigins.set(callback, inferred)
  return inferred
}

const nativeRequestAnimationFrame = window.requestAnimationFrame.bind(window)
const nativeCancelAnimationFrame = window.cancelAnimationFrame.bind(window)

/**
 * Count executed rAF callbacks per frame origin, and time them. Counting is O(1)
 * per executed callback; the only added cost is one wrapper closure per
 * registration, plus a stack capture for anonymous callbacks registered while a
 * census is open. The timing is what separates "the engine costs this frame" from
 * "the engine merely runs every frame".
 */
function patchedRequestAnimationFrame(callback: FrameRequestCallback): number {
  const origin = classifyFrameCallback(callback as TaggedFrameCallback)
  const name = callback.name === '' ? origin : callback.name
  return nativeRequestAnimationFrame((time: number) => {
    const census = activeCensus
    const started = census === null ? 0 : performance.now()
    callback(time)
    if (census !== null) {
      const elapsed = performance.now() - started
      census.total += 1
      const originCount = census.byOrigin.get(origin) ?? 0
      census.byOrigin.set(origin, originCount + 1)
      const nameCount = census.byName.get(name) ?? 0
      census.byName.set(name, nameCount + 1)
      census.msByOrigin.set(origin, (census.msByOrigin.get(origin) ?? 0) + elapsed)
      census.msByName.set(name, (census.msByName.get(name) ?? 0) + elapsed)
    }
  })
}

window.requestAnimationFrame = patchedRequestAnimationFrame
window.cancelAnimationFrame = nativeCancelAnimationFrame

/* -------------------------------------------------- frame-delta recording */

type FrameWindowKey = 'baseline' | 'stream' | 'after' | 'late'

const FRAME_WINDOW_KEYS: readonly FrameWindowKey[] = ['baseline', 'stream', 'after', 'late']

interface FrameDeltaWindow {
  active: boolean
  skipNext: boolean
  frames: number[]
}

const frameWindows: Record<FrameWindowKey, FrameDeltaWindow> = {
  baseline: { active: false, skipNext: false, frames: [] },
  stream: { active: false, skipNext: false, frames: [] },
  after: { active: false, skipNext: false, frames: [] },
  late: { active: false, skipNext: false, frames: [] },
}

const recorder = { last: 0, handle: 0 }

/**
 * Harness frame recorder: the only rAF loop this page starts itself. It is
 * tagged so the census can subtract it from the engine's own callbacks (it
 * contributes exactly one callback per frame).
 */
const recordFrame: TaggedFrameCallback = (now: number) => {
  const previous = recorder.last
  recorder.last = now
  const delta = now - previous
  if (previous > 0 && delta > 0 && delta < 2000) {
    for (const key of FRAME_WINDOW_KEYS) {
      const bucket = frameWindows[key]
      if (!bucket.active) continue
      // The first delta after opening spans the window boundary (its interval
      // started before the window did); drop it instead of biasing the average.
      if (bucket.skipNext) {
        bucket.skipNext = false
        continue
      }
      bucket.frames.push(delta)
    }
  }
  recorder.handle = requestAnimationFrame(recordFrame)
}
recordFrame.__perfOrigin = 'recorder'

/* ------------------------------------------------------------- run state */

interface PerfStreamOptions {
  cps?: number
  durationMs?: number
  chars?: number
}

interface PerfFlowStyle {
  minHeight: string
  paddingBottom: string
}

interface PerfStats {
  rows: number
  phase: string
  producerComplete: boolean
  active: boolean
  streaming: boolean
  displayChars: number
  replyChars: number
  streamFrames: number[]
  afterFrames: number[]
  baselineFrames: number[]
  lateFrames: number[]
  afterWindowMs: number
  lateWindowStartMs: number
  rafWindowStartMs: number
  rafPerSecondBefore: number
  rafPerSecondAfter: number
  rafPerSecondLate: number
  rafEnginePerSecondBefore: number
  rafEnginePerSecondAfter: number
  rafEnginePerSecondLate: number
  rafBefore: FrameCallbackCensus | null
  rafAfter: FrameCallbackCensus | null
  rafLate: FrameCallbackCensus | null
  rafAfterTimeline: PerfTimelineEntry[]
  rowsWithTransform: number
  rowsWithWillChange: number
  flowStyle: PerfFlowStyle
  statusMarginTop: string
  statusMarginBottom: string
  statusPresent: boolean
  composerPresent: boolean
  flowChildren: number
  portScrollHeight: number
  portScrollTop: number
  portClientHeight: number
  mountReady: boolean
  afterReady: boolean
  errors: string[]
}

type PerfPhase = 'idle' | 'baseline' | 'streaming' | 'draining' | 'settled'

interface Gate {
  readonly promise: Promise<void>
  resolve: () => void
}

function createGate(): Gate {
  let resolveFn: () => void = () => {}
  const promise = new Promise<void>(resolve => {
    resolveFn = resolve
  })
  return { promise, resolve: () => { resolveFn() } }
}

interface PerfRunState {
  rows: number
  phase: PerfPhase
  producerComplete: boolean
  active: boolean
  streaming: boolean
  displayChars: number
  replyChars: number
  completeAtMs: number
  mountReady: boolean
  afterReady: boolean
  rafBefore: FrameCallbackCensus | null
  rafAfter: FrameCallbackCensus | null
  rafLate: FrameCallbackCensus | null
  rafAfterTimeline: PerfTimelineEntry[]
  errors: string[]
  mountGate: Gate
  afterGate: Gate
}

function createRunState(rows: number): PerfRunState {
  return {
    rows,
    phase: 'idle',
    producerComplete: false,
    active: false,
    streaming: false,
    displayChars: 0,
    replyChars: 0,
    completeAtMs: 0,
    mountReady: false,
    afterReady: false,
    rafBefore: null,
    rafAfter: null,
    rafLate: null,
    rafAfterTimeline: [],
    errors: [],
    mountGate: createGate(),
    afterGate: createGate(),
  }
}

let run: PerfRunState = createRunState(DEFAULT_ROWS)
let runTimers: number[] = []
let producerTimer: number | null = null
let root: Root | null = null
let rootRunId = 0

function scheduleLater(delayMs: number, fn: () => void): void {
  runTimers.push(window.setTimeout(fn, delayMs))
}

function openFrameWindow(key: FrameWindowKey): FrameDeltaWindow {
  const bucket = frameWindows[key]
  bucket.frames = []
  bucket.skipNext = true
  bucket.active = true
  return bucket
}

function closeFrameWindow(key: FrameWindowKey): void {
  frameWindows[key].active = false
}

function openCensus(windowMs: number, assign: (census: FrameCallbackCensus) => void): void {
  const accumulator: CensusAccumulator = { total: 0, byOrigin: new Map(), byName: new Map(),
    msByOrigin: new Map(), msByName: new Map() }
  activeCensus = accumulator
  scheduleLater(windowMs, () => {
    if (activeCensus === accumulator) activeCensus = null
    assign({
      windowMs,
      total: accumulator.total,
      byOrigin: Object.fromEntries(accumulator.byOrigin),
      byName: Object.fromEntries(accumulator.byName),
      msByOrigin: Object.fromEntries([...accumulator.msByOrigin].map(([key, value]) => [key, roundMs(value)])),
      msByName: Object.fromEntries([...accumulator.msByName].map(([key, value]) => [key, roundMs(value)])),
    })
  })
}

const roundMs = (value: number): number => Math.round(value * 100) / 100

function stopProducer(): void {
  if (producerTimer === null) return
  window.clearInterval(producerTimer)
  producerTimer = null
}

function resetRunState(rows: number): void {
  stopProducer()
  for (const timer of runTimers) window.clearTimeout(timer)
  runTimers = []
  for (const key of FRAME_WINDOW_KEYS) {
    const bucket = frameWindows[key]
    bucket.active = false
    bucket.skipNext = false
    bucket.frames = []
  }
  activeCensus = null
  run = createRunState(rows)
  run.phase = 'baseline'
}

function recordError(message: string): void {
  run.errors.push(message)
  if (run.errors.length > 20) run.errors.shift()
}

window.addEventListener('error', event => { recordError(`error: ${event.message}`) })
window.addEventListener('unhandledrejection', event => { recordError(`rejection: ${String(event.reason)}`) })

/* ------------------------------------------------------------ stats reader */

function inlineOrComputed(element: HTMLElement | null, property: 'marginTop' | 'marginBottom'): string {
  if (element === null) return ''
  const inline = element.style[property]
  if (inline !== '') return inline
  return getComputedStyle(element)[property]
}

function engineCallbacksOf(census: FrameCallbackCensus | null): number {
  if (census === null) return 0
  return census.total - (census.byOrigin.recorder ?? 0)
}

function readStats(): PerfStats {
  const port = document.querySelector<HTMLElement>('[data-conversation-scroll]')
  const flow = port?.querySelector<HTMLElement>('[data-chat-flow]') ?? null
  const status = port?.querySelector<HTMLElement>('[data-chat-flow] > [role="status"]') ?? null
  const composer = port?.querySelector<HTMLElement>('[data-composer-seat]') ?? null
  const children = flow === null
    ? []
    : [...flow.children].filter((child): child is HTMLElement => child instanceof HTMLElement)
  const anchored = children.filter(child => child.hasAttribute('data-chat-anchor-key'))
  return {
    rows: anchored.length,
    phase: run.phase,
    producerComplete: run.producerComplete,
    active: run.active,
    streaming: run.streaming,
    displayChars: run.displayChars,
    replyChars: run.replyChars,
    streamFrames: [...frameWindows.stream.frames],
    afterFrames: [...frameWindows.after.frames],
    baselineFrames: [...frameWindows.baseline.frames],
    lateFrames: [...frameWindows.late.frames],
    afterWindowMs: AFTER_WINDOW_MS,
    lateWindowStartMs: LATE_WINDOW_START_MS,
    rafWindowStartMs: RAF_WINDOW_START_MS,
    rafPerSecondBefore: run.rafBefore?.total ?? 0,
    rafPerSecondAfter: run.rafAfter?.total ?? 0,
    rafPerSecondLate: run.rafLate?.total ?? 0,
    rafEnginePerSecondBefore: engineCallbacksOf(run.rafBefore),
    rafEnginePerSecondAfter: engineCallbacksOf(run.rafAfter),
    rafEnginePerSecondLate: engineCallbacksOf(run.rafLate),
    rafBefore: run.rafBefore,
    rafAfter: run.rafAfter,
    rafLate: run.rafLate,
    rafAfterTimeline: run.rafAfterTimeline.map(entry => ({ ...entry })),
    rowsWithTransform: children.filter(child => child.style.transform !== '').length,
    rowsWithWillChange: children.filter(child => child.style.willChange !== '').length,
    flowStyle: {
      minHeight: flow?.style.minHeight ?? '',
      paddingBottom: flow?.style.paddingBottom ?? '',
    },
    statusMarginTop: inlineOrComputed(status, 'marginTop'),
    statusMarginBottom: inlineOrComputed(status, 'marginBottom'),
    statusPresent: status !== null,
    composerPresent: composer !== null,
    flowChildren: children.length,
    portScrollHeight: port?.scrollHeight ?? 0,
    portScrollTop: port?.scrollTop ?? 0,
    portClientHeight: port?.clientHeight ?? 0,
    mountReady: run.mountReady,
    afterReady: run.afterReady,
    errors: [...run.errors],
  }
}

/* ------------------------------------------------------------ page control */

interface PerfController {
  stream: ((options: PerfStreamOptions) => void) | null
}

const controller: PerfController = { stream: null }

/** Producer completion: the instant the completion handoff can start. */
function markProducerComplete(): void {
  if (run.producerComplete) return
  run.producerComplete = true
  run.completeAtMs = performance.now()
  run.phase = 'draining'
  closeFrameWindow('stream')
  openFrameWindow('after')
  scheduleLater(AFTER_WINDOW_MS, () => { closeFrameWindow('after') })
  scheduleLater(LATE_WINDOW_START_MS, () => { openFrameWindow('late') })
  scheduleLater(LATE_WINDOW_START_MS + LATE_WINDOW_MS, () => { closeFrameWindow('late') })
  // One census per second of the completion tail. A self-rescheduling loop
  // shows up as a constant per-second callback count and stops (or never
  // stops) at a visible point in this series.
  for (let index = 0; index < TIMELINE_WINDOWS; index += 1) {
    const startMs = index * TIMELINE_STEP_MS
    scheduleLater(startMs, () => {
      openCensus(TIMELINE_STEP_MS, census => {
        run.rafAfterTimeline.push({
          startMs,
          windowMs: TIMELINE_STEP_MS,
          total: census.total,
          engine: engineCallbacksOf(census),
          byName: census.byName,
          byOrigin: census.byOrigin,
        })
        if (startMs === RAF_WINDOW_START_MS) run.rafAfter = census
        if (startMs === LATE_WINDOW_START_MS) run.rafLate = census
      })
    })
  }
  scheduleLater(LATE_WINDOW_START_MS + LATE_WINDOW_MS + GATE_MARGIN_MS, () => {
    run.afterReady = true
    run.afterGate.resolve()
  })
}

function scheduleBaselineWindows(): void {
  scheduleLater(BASELINE_WINDOW_START_MS, () => {
    openFrameWindow('baseline')
    openCensus(BASELINE_WINDOW_MS, census => { run.rafBefore = census })
  })
  scheduleLater(BASELINE_WINDOW_START_MS + BASELINE_WINDOW_MS, () => { closeFrameWindow('baseline') })
  scheduleLater(BASELINE_WINDOW_START_MS + BASELINE_WINDOW_MS + GATE_MARGIN_MS, () => {
    run.mountReady = true
    run.mountGate.resolve()
  })
}

/** Full React unmount + remount, so "fresh mount" and "after streaming" differ. */
function mountTranscript(rowCount: number): void {
  const container = document.getElementById('root')
  if (container === null) throw new Error('perf harness: #root container is missing')
  resetRunState(rowCount)
  if (root !== null) root.unmount()
  rootRunId += 1
  const next = createRoot(container)
  root = next
  next.render(<PerfTranscript key={rootRunId} rowCount={rowCount} />)
  scheduleBaselineWindows()
}

function installPageApi(): void {
  window.__perfMount = rowCount => { mountTranscript(rowCount) }
  window.__perfStream = options => {
    if (controller.stream === null) throw new Error('perf harness: transcript not mounted')
    controller.stream(options)
  }
  window.__perfStats = () => readStats()
  window.__perfWait = async kind => {
    await (kind === 'after' ? run.afterGate.promise : run.mountGate.promise)
  }
}

/* -------------------------------------------------------------- components */

interface PerfRowSpec {
  key: string
  kind: 'user' | 'assistant'
  text: string
}

function buildRows(rowCount: number): PerfRowSpec[] {
  const specs: PerfRowSpec[] = []
  for (let index = 0; index < rowCount; index += 1) {
    // The last row is always the assistant row that streams, at any rowCount.
    const kind: 'user' | 'assistant' = index === rowCount - 1
      ? 'assistant'
      : index % 2 === 0 ? 'user' : 'assistant'
    specs.push({ key: `turn-${index}`, kind, text: historyRowText(index, kind) })
  }
  return specs
}

/** Settled row. Memoized so a streaming commit re-renders only the tail row. */
const HistoryRow = memo(function HistoryRow({ spec, speedCpsRef }: {
  spec: PerfRowSpec
  speedCpsRef: { current: number }
}) {
  if (spec.kind === 'user') {
    return (
      <div
        className={`${styles.row} ${styles.userRow}`}
        data-chat-anchor-key={spec.key}
        data-chat-flow-key={spec.key}
        data-chat-flow-kind="user"
      >
        <div className={styles.rowText}>{spec.text}</div>
      </div>
    )
  }
  return (
    <div
      className={`${styles.row} ${styles.assistantRow}`}
      data-chat-anchor-key={spec.key}
      data-chat-flow-key={spec.key}
      data-chat-flow-kind="assistant"
    >
      <FollowHost active={false} predictive={false} speedCpsRef={speedCpsRef}>
        <div className={styles.rowText}>{spec.text}</div>
      </FollowHost>
    </div>
  )
})

function PerfTranscript({ rowCount }: { rowCount: number }) {
  const portRef = useRef<HTMLDivElement>(null)
  const speedCpsRef = useRef(DEFAULT_CPS)
  const revealedCharsRef = useRef(0)
  const revealScaleRef = useRef(1)
  const historySpeedRef = useRef(0)

  const [reply, setReply] = useState('')
  const [producerComplete, setProducerComplete] = useState(false)
  const [streaming, setStreaming] = useState(false)

  const display = useSmoothStreamContent(reply, {
    enabled: streaming || producerComplete,
    inputComplete: producerComplete,
    preset: 'balanced',
    defaultCps: DEFAULT_CPS,
    speedCpsRef,
    revealedCharsRef,
    revealScaleRef,
    onRevealCommit: () => { notifyFollowCommit(portRef.current) },
  })

  const revealing = display.length < reply.length
  const active = streaming || (producerComplete && revealing)

  const finishProducer = useCallback(() => {
    stopProducer()
    setStreaming(false)
    setProducerComplete(true)
    markProducerComplete()
  }, [])

  const startStream = useCallback((options: PerfStreamOptions) => {
    stopProducer()
    const cps = options.cps ?? DEFAULT_CPS
    const durationMs = options.durationMs ?? DEFAULT_DURATION_MS
    const chars = options.chars ?? Math.round((cps * durationMs) / 1000 * PRODUCER_OVERSHOOT)
    const full = buildReply(chars)
    const chunk = Math.max(1, Math.round((cps * PRODUCER_TICK_MS) / 1000))
    const startedAt = performance.now()
    let written = 0
    run.replyChars = full.length
    run.phase = 'streaming'
    setReply('')
    setProducerComplete(false)
    setStreaming(true)
    openFrameWindow('stream')
    producerTimer = window.setInterval(() => {
      written = Math.min(full.length, written + chunk)
      setReply(full.slice(0, written))
      if (performance.now() - startedAt >= durationMs) finishProducer()
    }, PRODUCER_TICK_MS)
  }, [finishProducer])

  useEffect(() => {
    controller.stream = startStream
    return () => {
      if (controller.stream === startStream) controller.stream = null
    }
  }, [startStream])

  // Publish the live phase for `__perfStats` on every commit.
  useEffect(() => {
    run.streaming = streaming
    run.active = active
    run.displayChars = display.length
    run.replyChars = reply.length
    if (streaming) run.phase = 'streaming'
    else if (producerComplete) run.phase = revealing ? 'draining' : 'settled'
  })

  const rows = useMemo(() => buildRows(rowCount), [rowCount])
  const tailIndex = rows.length - 1

  const statusLabel = streaming
    ? `streaming at ${DEFAULT_CPS} cps`
    : producerComplete ? (revealing ? 'draining the reveal queue' : 'reply complete') : 'idle'

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <span className={styles.headerTitle}>Long transcript performance harness</span>
        <span className={styles.headerFacts}>
          <span>rows <span className={styles.factValue}>{rows.length}</span></span>
          <span>phase <span className={styles.factValue}>{run.phase}</span></span>
          <span>chars <span className={styles.factValue}>{display.length}</span></span>
          <span>active <span className={styles.factValue}>{String(active)}</span></span>
        </span>
      </div>

      <div ref={portRef} className={styles.port} data-conversation-scroll="">
        <div className={styles.flow} data-chat-flow="">
          {rows.map((spec, index) => (index === tailIndex ? (
            <div
              key={spec.key}
              className={`${styles.row} ${styles.assistantRow}`}
              data-chat-anchor-key={spec.key}
              data-chat-flow-key={spec.key}
              data-chat-flow-kind="assistant"
            >
              <FollowHost
                active={active}
                predictive={streaming}
                speedCpsRef={speedCpsRef}
                revealedCharsRef={revealedCharsRef}
                revealScaleRef={revealScaleRef}
              >
                <div className={styles.streamText}>{display}</div>
              </FollowHost>
            </div>
          ) : (
            <HistoryRow key={spec.key} spec={spec} speedCpsRef={historySpeedRef} />
          )))}

          <div className={styles.statusRow} role="status">
            <span className={styles.statusDot} />
            <span>{statusLabel}</span>
          </div>
        </div>

        <div className={styles.composerSeat} data-composer-seat="">
          <input
            className={styles.composerInput}
            readOnly
            value={streaming ? 'streaming…' : 'perf harness — drive it through window.__perfStream'}
          />
        </div>
      </div>
    </div>
  )
}

/* --------------------------------------------------------------- bootstrap */

declare global {
  interface Window {
    __perfMount: (rowCount: number) => void
    __perfStream: (options: PerfStreamOptions) => void
    __perfStats: () => PerfStats
    __perfWait: (kind: 'mount' | 'after') => Promise<void>
  }
}

installPageApi()
recorder.last = performance.now()
recorder.handle = requestAnimationFrame(recordFrame)
mountTranscript(DEFAULT_ROWS)
