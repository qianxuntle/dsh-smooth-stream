/**
 * Expanded-thinking frame-drop harness.
 *
 * `repro/perf-think.tsx` measures the thinking body in isolation: one small
 * port, one think block, no transcript behind it. That rig runs at full frame
 * rate, so it cannot see the defect this page exists to reproduce.
 *
 * The reported defect is bound to ONE state: the reasoning body EXPANDED with
 * its default capped height. That state adds three things the isolated rig
 * does not have:
 *
 *   1. a nested capped scroll box (`.thinkBody`, max-height 300px,
 *      `contain: layout`) whose content grows every frame,
 *   2. the `data-scrolled` mask ramp on that box, which only exists once the
 *      body has scrolled (i.e. exactly while it is being followed to the
 *      tail), and
 *   3. the think-tail glide, a scroll write on that box every frame.
 *
 * On top of that this page puts the body inside a REAL conversation port with
 * N history rows, the plugin's REAL `useConversationFollow` (through
 * `FollowHost`), the REAL reveal (`useSmoothStreamContent`), the REAL
 * logarithmic fade, and the REAL chunked body renderer — so every forced
 * layout the engine triggers has a realistic DOM to recompute.
 *
 * Page API (driven by scripts/measure-think-expand.mjs):
 *   window.__thinkMount({ chars, rows, blocks })
 *   window.__thinkStream({ cps, durationMs })
 *   window.__thinkStats()
 *   window.__thinkWait('mount' | 'stream')
 */
import { createRoot } from 'react-dom/client'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { FollowHost } from '../components/smooth-stream/src/client/FollowHost.tsx'
import { useSmoothStreamContent } from '../components/smooth-stream/src/client/useSmoothStreamContent.ts'
import { useFpsGuard } from '../components/smooth-stream/src/client/useFpsGuard.ts'
import { useLogarithmicFade, fadeHotPathStats, resetFadeHotPathStats } from '../components/smooth-stream/src/client/useLogarithmicFade.ts'
import { notifyFollowCommit } from '../components/smooth-stream/src/client/teleprompterGlide.ts'
import { useThinkTailGlide } from '../components/smooth-stream/src/client/useThinkTailGlide.ts'
import { thinkTailFrame } from '../components/smooth-stream/src/client/thinkTailGlide.ts'
import './perf-think-expand.module.css'

/** Sentence-shaped prose so wrapping behaviour matches real reasoning text. */
const SENTENCE = 'The kernel hands the stream to the reveal engine in chunks, and the reveal engine paces that backlog against the follow spring so the viewport never lurches when a line wraps. '

/** Mirrors the shipped THINK_CHUNK_CHARS. */
const THINK_CHUNK_CHARS = 2048
const THINK_BIDI_PATTERN = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u202a-\u202e\u2066-\u2069]/u

function buildText(chars: number): string {
  let out = ''
  let i = 0
  while (out.length < chars) {
    out += SENTENCE
    i += 1
    if (i % 7 === 0) out += '\n\n'
  }
  return out.slice(0, chars)
}

/**
 * A/B knobs, read once from the query string so a run can isolate one
 * suspected cost: the top-edge mask on the capped box, the tail glide's
 * per-frame scroll write, or the body scroll itself.
 */
const FLAGS = new URLSearchParams(window.location.search)
const flagOff = (name: string): boolean => FLAGS.get(name) === 'off'
const MASK_ON = !flagOff('mask')
const GLIDE_ON = !flagOff('glide')
/**
 * `private` runs the glide on its own rAF chain — the shape it had before it
 * joined the shared document clock. It exists so the rig can attribute the
 * cost of the shared-clock move instead of assuming it.
 */
const GLIDE_PRIVATE = FLAGS.get('glide') === 'private'
/**
 * `replace` restores the tail to React's "write the whole string into the
 * span" behaviour, so the rig can attribute the cost of the append-only tail
 * instead of assuming it.
 */
const TAIL_REPLACE = FLAGS.get('tail') === 'replace'

/* ------------------------------------------------------------------ body */

/**
 * Faithful replica of the shipped `ThinkBodyText`: an immutable measured
 * prefix plus one live tail span. The measured boundaries cost
 * `Range.getBoundingClientRect()` calls, so they are part of the real
 * per-frame budget and must stay in the rig.
 */
interface ThinkingChunk {
  text: string
  isolated: boolean
}
interface ThinkingChunks {
  source: string
  end: number
  chunks: readonly ThinkingChunk[]
  hasBidi: boolean
}
const emptyThinkingChunks = (): ThinkingChunks => ({ source: '', end: 0, chunks: [], hasBidi: false })

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}
function thinkingCodepointStart(text: string, offset: number): number {
  return offset > 0 && isHighSurrogate(text.charCodeAt(offset - 1)) ? offset - 1 : offset
}

function measuredThinkingBoundaries(node: Text, text: string): number[] | null {
  if (THINK_BIDI_PATTERN.test(text)) return null
  const range = node.ownerDocument.createRange()
  if (typeof range.getBoundingClientRect !== 'function') return null
  const topAt = (offset: number): number | null => {
    const start = thinkingCodepointStart(text, offset)
    range.setStart(node, start)
    range.setEnd(node, Math.min(text.length, start + (isHighSurrogate(text.charCodeAt(start)) ? 2 : 1)))
    const rect = range.getBoundingClientRect()
    return rect.height > 0 && Number.isFinite(rect.top) ? rect.top : null
  }
  const boundaries: number[] = []
  let start = 0
  while (text.length - start > THINK_CHUNK_CHARS * 2) {
    const target = thinkingCodepointStart(text, start + THINK_CHUNK_CHARS)
    const top = topAt(target)
    const startTop = topAt(start)
    if (top === null || startTop === null || top <= startTop + 0.5) return null
    let low = start
    let high = target
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      const middleTop = topAt(middle)
      if (middleTop === null) return null
      if (middleTop < top - 0.5) low = middle + 1
      else high = middle
    }
    const boundary = thinkingCodepointStart(text, low)
    const before = boundary > 0 ? topAt(thinkingCodepointStart(text, boundary - 1)) : null
    if (boundary <= start || topAt(boundary) !== top || before === null || before >= top - 0.5
      || (text[boundary - 1] === '\r' && text[boundary] === '\n')) return null
    boundaries.push(boundary)
    start = boundary
  }
  return boundaries
}

function FrozenThinkingChunks({ chunks }: { chunks: readonly ThinkingChunk[] }) {
  return <>{chunks.map((chunk, index) => (
    <span key={index} className={chunk.isolated ? 'thinkChunk' : undefined} data-thinking-chunk={chunk.isolated ? 'block' : 'inline'}>{chunk.text}</span>
  ))}</>
}

function ThinkBodyText({ shown }: { shown: string }) {
  const tailRef = useRef<HTMLSpanElement>(null)
  const [frozen, setFrozen] = useState<ThinkingChunks>(emptyThinkingChunks)
  const [layoutRevision, setLayoutRevision] = useState(0)
  const tailStateRef = useRef({ length: 0, start: -1, source: '' })
  const extendsFrozenSource = shown.startsWith(frozen.source)
  const bidiParagraph = extendsFrozenSource
    ? frozen.hasBidi || THINK_BIDI_PATTERN.test(shown.slice(frozen.source.length))
    : THINK_BIDI_PATTERN.test(shown)
  const append = extendsFrozenSource
    && (!bidiParagraph || !frozen.chunks.some(chunk => chunk.isolated))
  const next = append ? frozen : emptyThinkingChunks()
  if (!append) setFrozen(next)

  useLayoutEffect(() => {
    const tail = tailRef.current
    const body = tail?.parentElement
    if (body === undefined || body === null) return
    const reset = (): void => {
      setFrozen(emptyThinkingChunks())
      setLayoutRevision(value => value + 1)
    }
    let width: number | undefined
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
      const entry = entries.find(item => item.target === body)
      if (entry === undefined) return
      const nextWidth = entry.contentRect.width
      if (width !== undefined && nextWidth !== width) reset()
      width = nextWidth
    })
    observer?.observe(body)
    const fonts = body.ownerDocument.fonts
    fonts?.addEventListener('loadingdone', reset)
    const copy = (event: ClipboardEvent): void => {
      const selection = body.ownerDocument.getSelection()
      if (event.clipboardData === null || selection === null || selection.rangeCount !== 1 || selection.isCollapsed) return
      const range = selection.getRangeAt(0)
      if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return
      event.clipboardData.setData('text/plain', range.toString())
      event.preventDefault()
    }
    body.addEventListener('copy', copy)
    return () => {
      observer?.disconnect()
      fonts?.removeEventListener('loadingdone', reset)
      body.removeEventListener('copy', copy)
    }
  }, [])

  useLayoutEffect(() => {
    if (TAIL_REPLACE) return
    const tail = tailRef.current
    if (tail === null) return
    const state = tailStateRef.current
    let node = tail.firstChild
    if (node === null || node.nodeType !== 3) {
      tail.textContent = ''
      node = tail.ownerDocument.createTextNode('')
      tail.appendChild(node)
      state.length = 0
      state.start = -1
      state.source = ''
    }
    const textNode = node as Text
    const pureAppend = state.source !== ''
      && shown.length >= state.source.length
      && shown.startsWith(state.source)
    if (state.start === next.end && pureAppend) {
      const delta = shown.slice(state.source.length)
      state.source = shown
      if (delta === '') return
      textNode.appendData(delta)
      state.length += delta.length
      return
    }
    const desired = shown.slice(next.end)
    textNode.data = desired
    state.length = desired.length
    state.start = next.end
    state.source = shown
  }, [shown, next])

  useLayoutEffect(() => {
    if (shown.length - next.end <= THINK_CHUNK_CHARS * 2) return
    const text = shown.slice(next.end)
    const node = tailRef.current?.firstChild
    const measured = next.chunks.some(chunk => !chunk.isolated) || node?.nodeType !== 3
      ? null
      : measuredThinkingBoundaries(node as Text, text)
    const boundaries = measured ?? []
    if (measured === null) {
      let end = 0
      while (text.length - end > THINK_CHUNK_CHARS * 2) {
        end = thinkingCodepointStart(text, end + THINK_CHUNK_CHARS)
        boundaries.push(end)
      }
    }
    if (boundaries.length === 0) return
    let start = 0
    const chunks = [...next.chunks]
    for (const end of boundaries) {
      chunks.push({ text: text.slice(start, end), isolated: measured !== null })
      start = end
    }
    setFrozen({ source: shown, end: next.end + start, chunks, hasBidi: bidiParagraph })
  }, [shown, next, layoutRevision])

  return <><FrozenThinkingChunks chunks={next.chunks} />{TAIL_REPLACE
    ? <span ref={tailRef}>{shown.slice(next.end)}</span>
    : <span ref={tailRef} />}</>
}

/* ----------------------------------------------------------------- block */

interface ThinkBlockProps {
  text: string
  streaming: boolean
}

/**
 * The glide as it was BEFORE it joined the shared document clock: its own
 * rAF chain, reading the body's geometry after the follow engine had already
 * written the port. Kept in the rig so the shared-clock move can be measured
 * rather than assumed.
 */
function usePrivateThinkTailGlide(options: {
  active: boolean
  bodyRef: RefObject<HTMLDivElement | null>
  followActiveRef: { readonly current: boolean }
  userScrolledRef: { readonly current: boolean }
}): void {
  const { active, bodyRef, followActiveRef, userScrolledRef } = options
  const rafIdRef = useRef(0)
  const glideRef = useRef({ lastMs: 0, velocity: 0, scrollHeight: 0 })
  useEffect(() => {
    if (!active) return
    const el = bodyRef.current
    if (el === null) return
    if (rafIdRef.current !== 0) return
    const glideToTail = (now: number): void => {
      rafIdRef.current = 0
      if (!followActiveRef.current || userScrolledRef.current) return
      const frame = thinkTailFrame(glideRef.current, {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        reduced: false,
      }, now)
      glideRef.current = {
        lastMs: frame.lastMs,
        velocity: frame.velocity,
        scrollHeight: frame.scrollHeight,
      }
      if (frame.write !== null) el.scrollTop = frame.write
      if (frame.again) rafIdRef.current = requestAnimationFrame(glideToTail)
    }
    rafIdRef.current = requestAnimationFrame(glideToTail)
    return () => {
      if (rafIdRef.current !== 0) {
        cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = 0
      }
    }
  }, [active, bodyRef, followActiveRef, userScrolledRef])
}

function ThinkBlock({ text, streaming }: ThinkBlockProps) {
  const { shouldHoldBack } = useFpsGuard(streaming)
  const speedCpsRef = useRef(35)
  const revealedCharsRef = useRef(0)
  const revealScaleRef = useRef(1)
  const bodyRef = useRef<HTMLDivElement>(null)
  const summaryRef = useRef<HTMLSpanElement>(null)
  const commitAnchorRef = useRef<HTMLDivElement>(null)
  const followActiveRef = useRef(false)
  followActiveRef.current = streaming
  const userScrolledRef = useRef(false)

  const displayed = useSmoothStreamContent(text, {
    // The shipped thinking body: the reveal only runs while the body is
    // EXPANDED, and plain text is allowed to catch up above a 512-char
    // backlog (fast long-thinking providers exceed the aesthetic 600 cps).
    enabled: streaming,
    inputComplete: !streaming,
    preset: 'balanced',
    maxLiveLagChars: 512,
    shouldHoldBack,
    speedCpsRef,
    revealedCharsRef,
    revealScaleRef,
    onRevealCommit: () => { notifyFollowCommit(commitAnchorRef.current) },
  })
  const shown = streaming ? displayed : text
  useLogarithmicFade(bodyRef, true, streaming, speedCpsRef)

  // The think body scrolls itself to the bottom while it streams — the
  // SHIPPED glide, so the rig measures the same code the app runs.
  useThinkTailGlide({
    elementRef: bodyRef,
    active: streaming && GLIDE_ON && !GLIDE_PRIVATE,
    reduced: false,
    followActiveRef,
    userScrolledRef,
  })
  usePrivateThinkTailGlide({
    active: streaming && GLIDE_ON && GLIDE_PRIVATE,
    bodyRef,
    followActiveRef,
    userScrolledRef,
  })

  // The capped box fades its top edge once it has scrolled — the shipped
  // `data-scrolled` contract, which is what puts the mask on the box.
  useEffect(() => {
    const el = bodyRef.current
    if (el === null) return
    const syncTopFade = (): void => {
      if (!MASK_ON) return
      if (el.scrollTop > 1) el.dataset.scrolled = ''
      else delete el.dataset.scrolled
    }
    const onScroll = (): void => {
      syncTopFade()
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 30
      if (atBottom) userScrolledRef.current = false
    }
    syncTopFade()
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => { el.removeEventListener('scroll', onScroll) }
  }, [])

  // The summary line tracks the tail while running.
  useEffect(() => {
    const el = summaryRef.current
    if (el === null) return
    el.scrollLeft = streaming ? el.scrollWidth - el.clientWidth : 0
  }, [streaming, shown])

  return (
    <div className="follow" ref={commitAnchorRef}>
      <div className="think">
        <div className="thinkRow">
          <span className="thinkTitle">思考</span>
          <span ref={summaryRef} className="thinkSummary">{shown.slice(-160)}</span>
        </div>
        <FollowHost
          active={streaming}
          predictive={streaming}
          speedCpsRef={speedCpsRef}
          revealedCharsRef={revealedCharsRef}
          revealScaleRef={revealScaleRef}
        >
          <div ref={bodyRef} className="thinkBody"><ThinkBodyText shown={shown} /></div>
        </FollowHost>
      </div>
    </div>
  )
}

/** Tiny indirection so the effect's guard reads like the shipped source. */

/* ------------------------------------------------------------------- app */

interface BlockState {
  key: number
  text: string
  streaming: boolean
}

let setBlocks: ((updater: (prev: BlockState[]) => BlockState[]) => void) | null = null
let setRowsExternal: ((rows: number) => void) | null = null

function HistoryRows({ rows }: { rows: number }) {
  const body = useMemo(() => Array.from({ length: rows }, (_, index) => (
    <div key={index} className="historyRow">
      <p>第 {index + 1} 轮：流式揭示引擎把离散的到达流转成连续视觉运动，核心是字符队列、浮点债务与弹簧滞后三层缓冲。</p>
      <p>验证方式是一条长会话里连续折行、突发断流与收尾折叠，<code>scrollTop</code> 每一帧都要保持单调且无回弹。</p>
    </div>
  )), [rows])
  return <>{body}</>
}

function App() {
  const [rows, setRows] = useState(0)
  const [blocks, setBlocksState] = useState<BlockState[]>([])
  setBlocks = setBlocksState
  setRowsExternal = setRows
  return (
    <div data-conversation-scroll className="port">
      <div data-chat-flow className="flow">
        <HistoryRows rows={rows} />
        {blocks.map(block => (
          <ThinkBlock key={block.key} text={block.text} streaming={block.streaming} />
        ))}
        <div role="status" className="status">生成中…</div>
      </div>
      <div data-composer-seat className="seat">输入…</div>
    </div>
  )
}

const container = document.getElementById('root')!
createRoot(container).render(<App />)

/* ---------------------------------------------------------------- harness */

const frameDeltas: Record<string, number[]> = { baseline: [], stream: [] }
let rafTicks = 0
let mark: ((kind: string) => void) | null = null
let lastTs = 0
const waiters: Record<string, (() => void) | undefined> = { mount: undefined, stream: undefined }

const loop = (now: number): void => {
  rafTicks += 1
  const bucket = mark
  if (bucket !== null) {
    if (lastTs !== 0) frameDeltas[bucket]!.push(now - lastTs)
    lastTs = now
  } else {
    lastTs = 0
  }
  requestAnimationFrame(loop)
}
requestAnimationFrame(loop)

const settle = (kind: string, ms: number): Promise<void> => new Promise(resolve => {
  mark = kind
  frameDeltas[kind] = []
  lastTs = 0
  setTimeout(() => {
    mark = null
    lastTs = 0
    waiters[kind]?.()
    resolve()
  }, ms)
})

interface MountOptions {
  chars: number
  rows: number
  blocks: number
}

declare global {
  interface Window {
    __thinkMount: (options: MountOptions) => Promise<void>
    __thinkStream: (options: { cps: number, durationMs: number }) => Promise<void>
    __thinkStats: () => unknown
    __thinkWait: (kind: 'mount' | 'stream') => Promise<void>
    __thinkSetRows: (rows: number) => void
  }
}

window.__thinkWait = kind => new Promise<void>(resolve => { waiters[kind] = resolve })

let corpusChars = 20000
let streamedText = ''

window.__thinkMount = async (options: MountOptions) => {
  const { chars, rows, blocks } = options
  corpusChars = chars
  setRowsExternal?.(rows)
  // The body starts EMPTY and the whole reasoning text arrives through the
  // reveal, exactly as it does in the app. Pre-filling it would hide the
  // per-commit boundary measurement, which is the cost that only exists while
  // the body streams.
  setBlocks?.(() => Array.from({ length: blocks }, (_, index) => ({
    key: index,
    text: '',
    streaming: false,
  })))
  await new Promise(resolve => setTimeout(resolve, 200))
  resetFadeHotPathStats()
  await settle('baseline', 1000)
}

window.__thinkStream = async ({ cps, durationMs }) => {
  // The producer hands over the whole corpus; the reveal drains it at the
  // plain-text catch-up rate (up to MAX_LIVE_RECOVERY_CPS), which is the
  // regime the real thinking body runs in.
  const tailChars = Math.max(corpusChars, Math.round(cps * (durationMs / 1000)))
  const tail = buildText(tailChars)
  streamedText = tail
  setBlocks?.(prev => prev.map(block => ({
    ...block,
    text: block.text + tail,
    streaming: true,
  })))
  await settle('stream', durationMs)
  setBlocks?.(prev => prev.map(block => ({ ...block, streaming: false })))
}

window.__thinkStats = () => ({
  baseline: frameDeltas.baseline ?? [],
  stream: frameDeltas.stream ?? [],
  rafTicks,
  fade: { ...fadeHotPathStats },
  streamedText,
})
