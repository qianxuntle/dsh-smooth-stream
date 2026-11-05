/**
 * Thinking-path frame-drop harness.
 *
 * `perf-long-transcript.html` measures the ANSWER path (FollowHost +
 * useSmoothStreamContent over a markdown-ish row). The reported defect is
 * specific to THINKING: the Think disclosure mounts the plugin's logarithmic
 * fade over a plain-text body, and that controller re-derives the root's ENTIRE
 * text on every reconcile. This page reproduces that composition verbatim:
 *
 *   useSmoothStreamContent(text)      reveal cadence (private rAF chain)
 *   useLogarithmicFade(thinkBody)     logarithmic tail fade (shared clock)
 *   latestLine(shown)                 per-render summary scan
 *   notifyFollowCommit + FollowHost   conversation follow correction
 *   the think-body bottom-scroll effect
 *
 * The knobs that matter are `--chars` (how much thinking text has accumulated,
 * i.e. how deep into the fade root's text the controller must walk) and
 * `--blocks` (how many think bodies are live at once).
 *
 * Page API (driven by scripts/measure-think.mjs):
 *   window.__thinkMount({ chars, blocks })
 *   window.__thinkStream({ cps, durationMs })
 *   window.__thinkStats()
 *   window.__thinkWait('mount' | 'stream')
 */
import { createRoot } from 'react-dom/client'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FollowHost } from '../components/smooth-stream/src/client/FollowHost.tsx'
import { useSmoothStreamContent } from '../components/smooth-stream/src/client/useSmoothStreamContent.ts'
import { useFpsGuard } from '../components/smooth-stream/src/client/useFpsGuard.ts'
import { useLogarithmicFade, fadeHotPathStats, resetFadeHotPathStats } from '../components/smooth-stream/src/client/useLogarithmicFade.ts'
import { notifyFollowCommit } from '../components/smooth-stream/src/client/teleprompterGlide.ts'
import { revealTailBoundary } from '../components/smooth-stream/src/client/revealTail.ts'
import './perf-think.module.css'

/** Sentence-shaped prose so wrapping behaviour matches real reasoning text. */
const SENTENCE = 'The kernel hands the stream to the reveal engine in chunks, and the reveal engine paces that backlog against the follow spring so the viewport never lurches when a line wraps. '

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
 * Mirrors TypewriterAssistantNodeView.latestLine(). */
function latestLine(text: string): string {
  const visible = text.trimEnd()
  const newline = visible.lastIndexOf('\n')
  return newline === -1 ? visible : visible.slice(newline + 1)
}

/** Frozen prefix + live tail, the shape ThinkBodyText renders. */
function ThinkBodyText({ shown, split }: { shown: string, split: boolean }) {
  const [frozen, setFrozen] = useState({ end: 0, text: '' })
  const boundary = split ? revealTailBoundary(shown) : 0
  if (frozen.end !== boundary) setFrozen({ end: boundary, text: shown.slice(0, boundary) })
  if (frozen.end === 0) return <>{shown}</>
  return (
    <>
      <span>{frozen.text}</span>
      <span>{shown.slice(frozen.end)}</span>
    </>
  )
}

interface ThinkBlockProps {
  text: string
  streaming: boolean
  fade: boolean
  summaryScan: boolean
  bodyScroll: boolean
  followCommit: boolean
  split: boolean
}

/** One Think disclosure arm: the exact hook set AnimatedReasoning mounts. */
function ThinkBlock({ text, streaming, fade, summaryScan, bodyScroll, followCommit, split }: ThinkBlockProps) {
  const { shouldHoldBack } = useFpsGuard(streaming)
  const [typing, setTyping] = useState(streaming)
  const speedCpsRef = useRef(35)
  const revealedCharsRef = useRef(0)
  const revealScaleRef = useRef(1)
  const bodyRef = useRef<HTMLDivElement>(null)
  const summaryRef = useRef<HTMLSpanElement>(null)
  const commitAnchorRef = useRef<HTMLDivElement>(null)
  const followActiveRef = useRef(false)
  followActiveRef.current = streaming
  const rafIdRef = useRef(0)

  const displayed = useSmoothStreamContent(text, {
    enabled: streaming,
    inputComplete: !streaming,
    preset: 'balanced',
    shouldHoldBack,
    speedCpsRef,
    revealedCharsRef,
    revealScaleRef,
    onRevealCommit: followCommit
      ? () => { notifyFollowCommit(commitAnchorRef.current) }
      : undefined,
  })
  const shown = streaming ? displayed : text
  const summary = !summaryScan
    ? (streaming ? shown.slice(-60) : text.slice(0, 60))
    : (streaming ? latestLine(shown) : text.slice(0, 60))
  useLogarithmicFade(bodyRef, fade, streaming, speedCpsRef)

  useEffect(() => { if (streaming) setTyping(true) }, [streaming])

  // The think body scrolls itself to the bottom while it streams.
  useEffect(() => {
    if (!streaming || !bodyScroll) return
    const el = bodyRef.current
    if (el === null) return
    if (rafIdRef.current === 0) {
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = 0
        if (!followActiveRef.current || el === null) return
        const delta = el.scrollHeight - el.scrollTop - el.clientHeight
        if (delta > 2) el.scrollTop = Number.MAX_SAFE_INTEGER
      })
    }
    return () => {
      if (rafIdRef.current !== 0) { cancelAnimationFrame(rafIdRef.current); rafIdRef.current = 0 }
    }
  }, [streaming, shown, bodyScroll])

  // The summary line tracks the tail while running.
  useEffect(() => {
    const el = summaryRef.current
    if (el === null) return
    el.scrollLeft = streaming ? el.scrollWidth - el.clientWidth : 0
  }, [streaming, summary])

  return (
    <div className="follow" ref={commitAnchorRef}>
      <div className="think">
        <div className="thinkRow">
          <span className="thinkTitle">思考</span>
          <span ref={summaryRef} className="thinkSummary">{summary}</span>
        </div>
        <FollowHost
          active={streaming}
          predictive={streaming}
          speedCpsRef={speedCpsRef}
          revealedCharsRef={revealedCharsRef}
          revealScaleRef={revealScaleRef}
        >
          <div ref={bodyRef} className="thinkBody"><ThinkBodyText shown={shown} split={split} /></div>
        </FollowHost>
      </div>
    </div>
  )
}

interface BlockState {
  key: number
  text: string
  streaming: boolean
  fade: boolean
  summaryScan: boolean
  bodyScroll: boolean
  followCommit: boolean
  split: boolean
}

interface MountOptions {
  chars: number
  blocks: number
  fade?: boolean
  summaryScan?: boolean
  bodyScroll?: boolean
  followCommit?: boolean
  split?: boolean
}

let setBlocks: ((updater: (prev: BlockState[]) => BlockState[]) => void) | null = null

function App() {
  const [blocks, setBlocksState] = useState<BlockState[]>([])
  setBlocks = setBlocksState
  return (
    <div data-conversation-scroll className="port">
      <div data-chat-flow className="flow">
        {blocks.map(block => (
          <ThinkBlock
            key={block.key}
            text={block.text}
            streaming={block.streaming}
            fade={block.fade}
            summaryScan={block.summaryScan}
            bodyScroll={block.bodyScroll}
            followCommit={block.followCommit}
            split={block.split}
          />
        ))}
        <div role="status" className="status">生成中…</div>
      </div>
      <div data-composer-seat className="seat">输入…</div>
    </div>
  )
}

const container = document.getElementById('root')!
createRoot(container).render(<App />)

/* ------------------------------------------------------------------ harness */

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

declare global {
  interface Window {
    __thinkMount: (options: MountOptions) => Promise<void>
    __thinkStream: (options: { cps: number, durationMs: number }) => Promise<void>
    __thinkStats: () => unknown
    __thinkWait: (kind: 'mount' | 'stream') => Promise<void>
  }
}

window.__thinkWait = kind => new Promise<void>(resolve => { waiters[kind] = resolve })

/**
 * Mount with the bulk of the thinking text already rendered and NOT streaming,
 * so the fade root owns `chars` of settled text before the measurement starts.
 * That is the shape of a real reasoning block mid-stream: a long body with a
 * live tail. If per-frame cost grows with `chars`, the cost is proportional to
 * the fade root's whole text rather than to the reveal delta.
 */
window.__thinkMount = async (options: MountOptions) => {
  const {
    chars, blocks, fade = true, summaryScan = true,
    bodyScroll = true, followCommit = true, split = true,
  } = options
  setBlocks?.(() => Array.from({ length: blocks }, (_, index) => ({
    key: index,
    text: buildText(chars),
    streaming: false,
    fade,
    summaryScan,
    bodyScroll,
    followCommit,
    split,
  })))
  await new Promise(resolve => setTimeout(resolve, 200))
  resetFadeHotPathStats()
  await settle('baseline', 1000)
}

/** Append a small tail and flip the blocks live: the streamed suffix. */
window.__thinkStream = async ({ cps, durationMs }) => {
  const tailChars = Math.max(64, Math.round(cps * (durationMs / 1000)))
  const tail = SENTENCE.repeat(Math.ceil(tailChars / SENTENCE.length)).slice(0, tailChars)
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
})
