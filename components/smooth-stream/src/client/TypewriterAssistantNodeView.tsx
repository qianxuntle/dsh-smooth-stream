import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { JsonBlock, MarkdownText, ImageGallery } from './primitives-compat.tsx'
import type { ImageLoader, MessageImageLabels } from '@deepseek-ai/dsh-client-ui-attachment'
import type { ChatNodeViewProps, TurnTailOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { belongsToFlowPart } from './flowPart.ts'
import { AnimatedDisclosure } from './AnimatedDisclosure.tsx'
import { IconThink } from './harnessIcons.ts'
import { notifyFollowCommit } from './teleprompterGlide.ts'
import { reportHotPath } from './debugRuntime.ts'
import { useSmoothStreamContent, type StreamSmoothingPreset } from './useSmoothStreamContent.ts'
import { useFpsGuard } from './useFpsGuard.ts'
import { useLogarithmicFade } from './useLogarithmicFade.ts'
import { useDecoupledMarkdown } from './useDecoupledMarkdown.ts'
import { useThinkTailGlide } from './useThinkTailGlide.ts'
import { FollowHost } from './FollowHost.tsx'
import { DEFAULT_STREAM_CONFIG, type StreamMode } from '../config.ts'
import {
  DEFAULT_THINK_FOLD,
  DEFAULT_TURN_FOLD,
  foldStateFor,
  type FoldOverride,
  type ThinkFoldPolicy,
} from '../fold-policy.ts'
import { DEFAULT_STREAM_SETTINGS, type StreamMotionPreference } from '../settings.ts'
import css from './TypewriterAssistantNodeView.module.css'

type AssistantProps = ChatNodeViewProps<'assistant-step'>
type MarkdownProps = Pick<ComponentProps<typeof MarkdownText>, 'labels' | 'fileMentions' | 'text'>

/**
 * Kernel seat for one expanded reasoning body. The takeover never names the
 * registry key itself: `index.ts` dispatches the kernel's
 * `conversation.chat.reasoning.body` child slot and hands the result here.
 * @param text - the reasoning text to render, already smoothed.
 * @param running - whether this block is still the streaming tail.
 * @returns the kernel's own body contribution.
 */
export type ReasoningBodySeat = (text: string, running: boolean) => ReactNode

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || window.matchMedia === undefined) return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return reduced
}

/**
 * Resolve whether the reveal engine should stay off for this view. The OS
 * preference wins only in `auto` mode: `force-smooth` keeps the engine on
 * machines where a system-wide reduce-motion switch (or a forced browser
 * flag) would otherwise silently bypass smoothing, and `force-reduced`
 * disables it even when the OS asks for motion. Credit: three-state design
 * proposed by @Zn-Dk in #21/#22.
 */
function useMotionReduced(preference: StreamMotionPreference): boolean {
  const system = usePrefersReducedMotion()
  if (preference === 'force-smooth') return false
  if (preference === 'force-reduced') return true
  return system
}

interface AnimatedMarkdownTextProps extends MarkdownProps {
  streaming: boolean
  logarithmicFade: boolean
  /** Whether the resolved reduced-motion gate keeps the reveal engine off. */
  motionReduced: boolean
  followSpeedCpsRef?: { current: number } | undefined
  followRevealedCharsRef?: { current: number } | undefined
  followRevealScaleRef?: { current: number } | undefined
  onPredictiveChange?: ((predictive: boolean) => void) | undefined
  /** Reports whether the final text arm still has visible reveal work. */
  onRevealActivityChange?: ((active: boolean) => void) | undefined
  preset: StreamSmoothingPreset
  shouldHoldBack: () => boolean
}

/** Conservative fallback before the streaming Markdown tail has geometry. */
const PREDICTIVE_WRAP_FALLBACK_CHARS = 32
const STREAM_ANNOUNCEMENT_INTERVAL_MS = 800
const STREAM_ANNOUNCEMENT_MAX_CHARS = 320

interface PendingTextGeometry {
  root: HTMLElement
  visibleText: string
  fontSize: number
  wrapThresholdWidth: number | null
}

function approximateInlineWidth(text: string, emPx: number): number {
  let width = 0
  for (const char of text) {
    if (/\s/u.test(char)) width += emPx * 0.33
    else if (/^[\x00-\x7f]$/u.test(char)) width += emPx * 0.56
    else width += emPx
  }
  return width
}


/** Whether buffered source can reach a new visual line before it drains. */
function pendingTextCanGrow(
  root: HTMLElement | null,
  visibleText: string,
  pending: string,
  geometryRef: { current: PendingTextGeometry | null },
): boolean {
  if (pending === '') return false
  if (/[\r\n]/u.test(pending)) return true
  const pendingChars = [...pending]
  if (pendingChars.length >= PREDICTIVE_WRAP_FALLBACK_CHARS) return true
  if (root === null) return false

  let geometry = geometryRef.current
  if (geometry?.root !== root) {
    const rootWidth = root.clientWidth || 600
    geometry = { root, visibleText, fontSize: 14, wrapThresholdWidth: Math.max(120, rootWidth * 0.4) }
    geometryRef.current = geometry
  }
  return approximateInlineWidth(pending, geometry.fontSize) >= (geometry.wrapThresholdWidth ?? (geometry.fontSize * PREDICTIVE_WRAP_FALLBACK_CHARS))
}

function announcementChunkEnd(source: string, start: number): number {
  const hardEnd = Math.min(source.length, start + STREAM_ANNOUNCEMENT_MAX_CHARS)
  if (hardEnd === source.length) return hardEnd
  const softStart = start + Math.floor(STREAM_ANNOUNCEMENT_MAX_CHARS * 0.6)
  for (let index = hardEnd - 1; index >= softStart; index -= 1) {
    if (/[\s.,;:!?]/u.test(source[index] ?? '')) return index + 1
  }
  return hardEnd
}

/** Pace screen-reader updates independently from visual reveal frames. */
interface StreamAnnouncementState {
  text: string
  revision: number
  present: boolean
}

/** A commit-driven live region isolated from the visible Markdown subtree. */
const StreamAnnouncement = memo(function StreamAnnouncement({
  text,
  active,
}: {
  text: string
  active: boolean
}) {
  const [announcement, setAnnouncement] = useState<StreamAnnouncementState>({
    text: '',
    revision: 0,
    present: active,
  })
  const sourceRef = useRef(text)
  const activeRef = useRef(active)
  const announcedOffsetRef = useRef(active ? 0 : text.length)
  const drainSourceRef = useRef<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const clearTimer = (): void => {
      if (timerRef.current === null) return
      clearTimeout(timerRef.current)
      timerRef.current = null
    }

    const publishNext = (source: string): boolean => {
      const start = Math.min(announcedOffsetRef.current, source.length)
      const end = announcementChunkEnd(source, start)
      if (end <= start) return false
      announcedOffsetRef.current = end
      setAnnouncement(previous => ({
        text: source.slice(start, end),
        revision: previous.revision + 1,
        present: true,
      }))
      return end < source.length
    }

    const hideAfterLinger = (): void => {
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (activeRef.current) return
        drainSourceRef.current = null
        setAnnouncement(previous => ({ ...previous, present: false }))
      }, STREAM_ANNOUNCEMENT_INTERVAL_MS)
    }

    const drainNext = (): void => {
      const source = drainSourceRef.current
      if (source === null) return
      if (!publishNext(source)) {
        hideAfterLinger()
        return
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (activeRef.current) return
        drainNext()
      }, STREAM_ANNOUNCEMENT_INTERVAL_MS)
    }

    const scheduleLive = (): void => {
      if (timerRef.current !== null || announcedOffsetRef.current >= sourceRef.current.length) return
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        if (!activeRef.current) return
        const source = sourceRef.current
        if (publishNext(source)) scheduleLive()
      }, STREAM_ANNOUNCEMENT_INTERVAL_MS)
    }

    const wasActive = activeRef.current
    const previousSource = sourceRef.current
    const continuingDrain = !active && !wasActive && drainSourceRef.current !== null
    if (
      !continuingDrain
      && (!text.startsWith(previousSource) || announcedOffsetRef.current > text.length)
    ) {
      announcedOffsetRef.current = 0
    }
    sourceRef.current = text
    activeRef.current = active

    if (active) {
      if (!wasActive) {
        clearTimer()
        drainSourceRef.current = null
        setAnnouncement(previous => ({
          text: '',
          revision: previous.revision + 1,
          present: true,
        }))
      }
      scheduleLive()
      return
    }

    if (!wasActive) {
      if (drainSourceRef.current === null) announcedOffsetRef.current = text.length
      return
    }

    clearTimer()
    drainSourceRef.current = text
    drainNext()
  }, [active, text])

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = null
  }, [])

  if (!active && !announcement.present) return null
  const activating = active && !activeRef.current
  return (
    <span
      className={css.visuallyHidden}
      aria-live="polite"
      aria-atomic="true"
    >
      <span key={announcement.revision}>{activating ? '' : announcement.text}</span>
    </span>
  )
})

/**
 * Smooth streaming text arm. While the reply runs, the accumulated source is
 * revealed through the smoother at a rate that tracks the model's arrival
 * and rendered by the Harness `MarkdownText`
 * streaming arm (incremental parse, frozen non-tail blocks), so there is no
 * raw-text tail and no text-to-markdown swap: the tree stays markdown
 * throughout. The outer assistant owner follows all text growth, including
 * the final drain, so wraps glide without a completion handoff. Once the
 * queue drains, the settled full parse (KaTeX math, fence highlighting, file
 * mentions) swaps in exactly once.
 */
/**
 * MEMOIZED, and that is the point.
 *
 * A long conversation keeps one answer body per turn, and the Markdown
 * subtree under it is the most expensive thing in the document. Without the
 * memo, every reveal commit re-rendered EVERY historical answer body: the
 * real app measured ~63ms of render work before the streaming answer was
 * even reached, which was the entire frame budget.
 *
 * Every prop is stable by construction — the text is a string, the labels
 * and mentions are memoized, the callbacks are `useCallback`/`useMemo` with
 * no dependencies — so a settled answer now bails out of the render
 * completely.
 */
const AnimatedMarkdownText = memo(function AnimatedMarkdownText({
  text,
  labels,
  fileMentions,
  streaming,
  logarithmicFade,
  motionReduced,
  followSpeedCpsRef,
  followRevealedCharsRef,
  followRevealScaleRef,
  onPredictiveChange,
  onRevealActivityChange,
  preset,
  shouldHoldBack,
}: AnimatedMarkdownTextProps) {
  const reduced = motionReduced
  const [typing, setTyping] = useState(streaming)
  const localSpeedCpsRef = useRef(35)
  const followRootRef = useRef<HTMLDivElement>(null)
  const predictionSourceRef = useRef<string | null>(null)
  const predictionStateRef = useRef(false)
  const predictionGeometryRef = useRef<PendingTextGeometry | null>(null)
  const speedCpsRef = followSpeedCpsRef ?? localSpeedCpsRef
  const displayed = useSmoothStreamContent(text, {
    enabled: typing && !reduced,
    inputComplete: !streaming,
    preset,
    shouldHoldBack,
    speedCpsRef,
    revealedCharsRef: followRevealedCharsRef,
    revealScaleRef: followRevealScaleRef,
    onRevealCommit: () => { notifyFollowCommit(followRootRef.current) },
  })
  const shown = reduced ? text : displayed
  const live = typing && !reduced
  const markdownShown = useDecoupledMarkdown(shown, live)
  useLogarithmicFade(followRootRef, logarithmicFade && !reduced, live, speedCpsRef)

  /**
   * Render+commit cost of the answer path.
   *
   * The answer grows on every reveal commit, and the Markdown renderer is
   * handed the whole text each time. This measures that cost separately
   * from the reasoning path, so a slow frame can be attributed to the one
   * that is actually slow.
   */
  const answerRenderStartedAtRef = useRef(0)
  answerRenderStartedAtRef.current = performance.now()
  useLayoutEffect(() => {
    reportHotPath('answer.renderCommit', performance.now() - answerRenderStartedAtRef.current)
  })

  useEffect(() => {
    const root = followRootRef.current
    if (root === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (predictionGeometryRef.current?.root === root) predictionGeometryRef.current = null
    })
    observer.observe(root)
    return () => { observer.disconnect() }
  }, [])

  useLayoutEffect(() => {
    if (onPredictiveChange === undefined) return
    const pending = text.slice(shown.length)
    const sourceChanged = predictionSourceRef.current !== text
    const next = !live || !streaming || pending === ''
      ? false
      : sourceChanged
        ? pendingTextCanGrow(followRootRef.current, shown, pending, predictionGeometryRef)
        : predictionStateRef.current
    predictionSourceRef.current = text
    predictionStateRef.current = next
    onPredictiveChange(next)
  }, [live, onPredictiveChange, shown, streaming, text])

  useLayoutEffect(() => {
    onRevealActivityChange?.(live)
  }, [live, onRevealActivityChange])

  // The stream closed: keep revealing the remaining queue, then swap to the
  // settled parse exactly once. The markdown tree stays mounted until then.
  useEffect(() => {
    if (typing && !streaming && shown.length === text.length) setTyping(false)
  }, [shown, streaming, text, typing])

  // A row can mount before the projection flips its assistant step to
  // `running`, which would freeze `typing` at false forever and leave the
  // reveal engine off for the whole reply. Re-arm on the rising edge so late
  // stream starts are still smoothed. (Adopted from #22 by @Zn-Dk.)
  useEffect(() => {
    if (streaming) setTyping(true)
  }, [streaming])

  if (!streaming && !live && text.trim() === '') return null

  return (
    <div ref={followRootRef} className={css.follow} data-follow-text="">
      <MarkdownText
        // `shown` stays authoritative through the completion drain: the
        // settled parse swaps in only when the queue has actually emptied.
        // Rendering `text` early bypasses the drain and teleports the tail.
        text={live ? markdownShown : text}
        streaming={live}
        labels={labels}
        fileMentions={live ? undefined : fileMentions}
      />
    </div>
  )
})

function imageLabels(t: AssistantProps['t']): MessageImageLabels {
  return {
    image: t('image.label'),
    open: t('image.openOriginal'),
    openNamed: label => t('image.openOriginalLabel', { label }),
    loading: t('image.loading'),
    loadFailed: t('image.loadFailed'),
    lightbox: {
      dialog: t('image.preview'),
      close: t('image.closePreview'),
    },
  }
}

/**
 * Apply searchable hidden state without unmounting a stable subtree 鈥?the
 * Host's completion fold hides the answer-inline reasoning this way, so the
 * takeover renderer must reproduce it to stay inside the contract: the row
 * disappears into the Host's process summary and comes back on find-in-page.
 * (Mirrors the Harness chat kit's `useSearchableHidden`.)
 */
function useSearchableHidden(
  hidden: boolean,
  reveal: () => void,
): RefObject<HTMLDivElement> {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    if (hidden && element.contains(element.ownerDocument.activeElement)) {
      reveal()
      return
    }
    if (hidden) element.setAttribute('hidden', 'until-found')
    else element.removeAttribute('hidden')
  }, [hidden, reveal])
  useEffect(() => {
    const element = ref.current
    if (element === null) return
    element.addEventListener('beforematch', reveal)
    return () => { element.removeEventListener('beforematch', reveal) }
  }, [reveal])
  return ref
}

/**
 * One answer-inline reasoning block wrapped in the Host's fold contract. The
 * Host computes the fold decision (turn closed, compact transcript, this node
 * is the answer) and delivers it through the `turnProcess` owner prop; when
 * folded the block hides into the Host's "thought" summary row instead of
 * staying mounted above the answer.
 */
function FoldableReasoning({
  hidden,
  reveal,
  children,
}: {
  hidden: boolean
  reveal: () => void
  children: ReactNode
}) {
  const ref = useSearchableHidden(hidden, reveal)
  return (
    <div ref={ref} data-turn-process-inline={hidden || undefined}>
      {children}
    </div>
  )
}

/**
 * Whether a code unit is whitespace `String.prototype.trimEnd` would strip.
 *
 * Covers ASCII whitespace plus the separators and no-break spaces that reach a
 * streamed model reply, so {@link latestLine} trims exactly what `trimEnd()`
 * did without ever materialising the trimmed copy.
 */
function isTrailingWhitespace(code: number): boolean {
  return code === 0x20 // space
    || (code >= 0x09 && code <= 0x0d) // tab, LF, VT, FF, CR
    || code === 0xa0 // no-break space
    || code === 0x1680 // ogham space mark
    || (code >= 0x2000 && code <= 0x200a) // en/em/thin spaces
    || code === 0x2028 || code === 0x2029 // line/paragraph separator
    || code === 0x202f || code === 0x205f // narrow/middle mathematical space
    || code === 0x3000 // ideographic space
    || code === 0xfeff // zero-width no-break space
}

// Preview only: the body always retains every source code unit for selection.
const THINK_SUMMARY_CHARS = 320
const THINK_CHUNK_CHARS = 2048
/**
 * Longest tail the boundary measurement will look at.
 *
 * The measurement binary-searches the tail with Range geometry probes, and
 * the first probe has to lay the tail's whole text node out — so its cost
 * grows with the tail. Measured in the real app, a 50k-character tail cost
 * 22-51ms in a single commit, which is a dropped frame on its own. A tail
 * this long only appears when the producer outran the reveal; the cheap
 * fixed-offset fallback freezes it instead, at no layout cost.
 */
const THINK_MEASURE_MAX_CHARS = 16384
const THINK_BIDI_PATTERN = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff\u202a-\u202e\u2066-\u2069]/u

function firstLine(text: string): string {
  const preview = text.slice(0, THINK_SUMMARY_CHARS)
  const newline = preview.indexOf('\n')
  let end = newline === -1 ? preview.length : newline
  if (end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1
  return preview.slice(0, end)
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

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

const FrozenThinkingChunks = memo(function FrozenThinkingChunks({ chunks }: { chunks: readonly ThinkingChunk[] }) {
  return <>{chunks.map((chunk, index) => (
    <span key={index} className={chunk.isolated ? css.thinkChunk : undefined} data-thinking-chunk={chunk.isolated ? 'block' : 'inline'}>{chunk.text}</span>
  ))}</>
})

/** Return a source-codepoint boundary, never the low half of an emoji. */
function thinkingCodepointStart(text: string, offset: number): number {
  return offset > 0 && isHighSurrogate(text.charCodeAt(offset - 1)) ? offset - 1 : offset
}

/** Read ONLY: all promotions use the same unmodified tail layout. */
function measuredThinkingBoundaries(node: Text, text: string): number[] | null {
  // A new block is also a new bidi paragraph. Line geometry alone cannot prove
  // equivalent bidi resolution across it, so retain inline layout for RTL and
  // explicit bidi controls rather than silently change their presentation.
  if (THINK_BIDI_PATTERN.test(text)) return null
  const range = node.ownerDocument.createRange()
  if (typeof range.getBoundingClientRect !== 'function') return null
  const probeStart = performance.now()
  let probes = 0
  const topAt = (offset: number): number | null => {
    const start = thinkingCodepointStart(text, offset)
    range.setStart(node, start)
    range.setEnd(node, Math.min(text.length, start + (isHighSurrogate(text.charCodeAt(start)) ? 2 : 1)))
    probes += 1
    const rect = range.getBoundingClientRect()
    return rect.height > 0 && Number.isFinite(rect.top) ? rect.top : null
  }
  const boundaries: number[] = []
  let start = 0
  // The whole tail is measured in ONE pass, and the result is frozen in one
  // write: measuring a boundary at a time would chain a state update per
  // boundary, and React's nested-update limit would reject the chain.
  //
  // The cost of a pass is the cost of laying the tail's text node out, which
  // grows with the tail. `THINK_MEASURE_MAX_CHARS` bounds it: a tail longer
  // than that is not measured at all, and the cheap fixed-offset fallback
  // freezes it instead. A tail that long only appears when the producer
  // outran the reveal, and freezing it inline is both safe and immediate.
  while (text.length - start > THINK_CHUNK_CHARS * 2) {
    const target = thinkingCodepointStart(text, start + THINK_CHUNK_CHARS)
    const top = topAt(target)
    const startTop = topAt(start)
    if (top === null || startTop === null || top <= startTop + 0.5) {
      reportHotPath('think.chunkMeasure.probes', probes)
      reportHotPath('think.chunkMeasure', performance.now() - probeStart)
      return null
    }
    // Find the first source character on target's ACTUAL visual line, not a
    // guessed width or a fixed source boundary. No layout writes in this loop.
    let low = start
    let high = target
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      const middleTop = topAt(middle)
      if (middleTop === null) {
        reportHotPath('think.chunkMeasure.probes', probes)
        reportHotPath('think.chunkMeasure', performance.now() - probeStart)
        return null
      }
      if (middleTop < top - 0.5) low = middle + 1
      else high = middle
    }
    const boundary = thinkingCodepointStart(text, low)
    const before = boundary > 0 ? topAt(thinkingCodepointStart(text, boundary - 1)) : null
    // Refuse ambiguous/non-monotone geometry rather than introduce a wrap.
    if (boundary <= start || topAt(boundary) !== top || before === null || before >= top - 0.5
      || (text[boundary - 1] === '\r' && text[boundary] === '\n')) {
      reportHotPath('think.chunkMeasure.probes', probes)
      reportHotPath('think.chunkMeasure', performance.now() - probeStart)
      return null
    }
    boundaries.push(boundary)
    start = boundary
  }
  reportHotPath('think.chunkMeasure.probes', probes)
  reportHotPath('think.chunkMeasure', performance.now() - probeStart)
  return boundaries
}

/** A bounded live formatting context, with immutable, measured line-start blocks. */
const ThinkBodyText = memo(function ThinkBodyText({ shown }: { shown: string }) {
  const tailRef = useRef<HTMLSpanElement>(null)
  const [frozen, setFrozen] = useState<ThinkingChunks>(emptyThinkingChunks)
  const [layoutRevision, setLayoutRevision] = useState(0)
  // The text currently in the live tail, the frozen offset it starts at, and
  // the source it was last synced against.
  const tailStateRef = useRef({ length: 0, start: -1, source: '' })
  const extendsFrozenSource = shown.startsWith(frozen.source)
  // Only the new tail can introduce bidi characters after an append. Retain the
  // full-prefix check so corrections (including equal-length edits) still reset.
  const bidiParagraph = extendsFrozenSource
    ? frozen.hasBidi || THINK_BIDI_PATTERN.test(shown.slice(frozen.source.length))
    : THINK_BIDI_PATTERN.test(shown)
  const append = extendsFrozenSource
    && (!bidiParagraph || !frozen.chunks.some(chunk => chunk.isolated))
  const next = append ? frozen : emptyThinkingChunks()
  // Corrections, including equal-length replacements, must not paint old text.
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
    // Only selections wholly inside this body are overridden. Range.toString
    // retains original source newlines instead of CSS block clipboard breaks.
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

  /**
   * Keep the live tail's DOM text in step with `shown`.
   *
   * The tail must APPEND, never be replaced. React writing the whole tail
   * string into the span re-set the text node's VALUE on every reveal commit,
   * and a text node's value change re-shapes and re-line-breaks the WHOLE
   * node. The capped body's tail runs to a few thousand characters, so that
   * was thousands of glyphs re-shaped and re-broken into lines on every
   * commit, at the reveal cadence — work that grows with the reasoning text
   * and exists only while the body is expanded.
   *
   * Appending the delta keeps the browser's shaping of the untouched prefix.
   * A frozen boundary moves the tail's start, and then the tail genuinely
   * shrinks, so that case replaces the text outright.
   */
  useLayoutEffect(() => {
    const tailWriteStart = performance.now()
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
    // The tail may only be APPENDED to when the source really is an extension
    // of what it was last synced against. A correction (the producer sending
    // different text) must never leave stale characters on screen.
    const pureAppend = state.source !== ''
      && shown.length >= state.source.length
      && shown.startsWith(state.source)
    if (state.start === next.end && pureAppend) {
      const delta = shown.slice(state.source.length)
      state.source = shown
      if (delta === '') return
      textNode.appendData(delta)
      state.length += delta.length
      reportHotPath('think.tailAppend', performance.now() - tailWriteStart)
      return
    }
    // The frozen boundary moved, or the source was corrected: rewrite it.
    const desired = shown.slice(next.end)
    textNode.data = desired
    state.length = desired.length
    state.start = next.end
    state.source = shown
    reportHotPath('think.tailRewrite', performance.now() - tailWriteStart)
  }, [shown, next])

  useLayoutEffect(() => {
    if (shown.length - next.end <= THINK_CHUNK_CHARS * 2) return
    const measuredStart = performance.now()
    const text = shown.slice(next.end)
    const node = tailRef.current?.firstChild
    const measured = next.chunks.some(chunk => !chunk.isolated) || node?.nodeType !== 3
      ? null
      : text.length > THINK_MEASURE_MAX_CHARS
        ? null
        : measuredThinkingBoundaries(node as Text, text)
    reportHotPath('think.chunkMeasure', performance.now() - measuredStart)
    reportHotPath('think.chunkMeasure.textLen', text.length)
    const boundaries = measured ?? []
    if (measured === null) {
      // JSDOM/hidden/nonmeasurable layout: immutable INLINE chunks only.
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
    // Exactly one write, after every geometry read has completed.
    setFrozen({ source: shown, end: next.end + start, chunks, hasBidi: bidiParagraph })
  }, [shown, next, layoutRevision])

  return <><FrozenThinkingChunks chunks={next.chunks} /><span ref={tailRef} /></>
})

/**
 * Which renderer draws a streaming reasoning body.
 *
 * `host` (the default) keeps the Host's own body for the whole block: the
 * Host's Markdown rendering, its translation, and everything else it brings.
 * The plugin's `smooth` body renders the reasoning as plain text and is much
 * cheaper per commit, but it gives up the Host's rendering — which is a
 * visible change to how a reasoning block reads, so it is opt-in.
 *
 * Read from `localStorage` so it can be switched in a running window, but
 * read ONCE per component: a synchronous storage read on every render would
 * be pure overhead on the hot path.
 */
function readBodyRenderer(): 'smooth' | 'host' {
  try {
    if (typeof localStorage === 'undefined') return 'host'
    return localStorage.getItem('dsh-smooth-stream:bodyRenderer') === 'smooth' ? 'smooth' : 'host'
  } catch {
    return 'host'
  }
}

function latestLine(text: string): string {
  // Both scan and allocation are bounded even for a huge single line or a
  // whitespace burst. This is only the disclosure preview, never the body.
  const floor = Math.max(0, text.length - THINK_SUMMARY_CHARS)
  let end = text.length
  while (end > floor && isTrailingWhitespace(text.charCodeAt(end - 1))) end -= 1
  if (end === floor) return ''
  let start = end
  while (start > floor && text.charCodeAt(start - 1) !== 0x0a) start -= 1
  if (start > 0 && isHighSurrogate(text.charCodeAt(start - 1))) start += 1
  return text.slice(start, end)
}

/**
 * Built-in Think disclosure with a smoothed `text` feed. Chevron and row
 * click stay on the disclosure chrome, which the plugin's AnimatedDisclosure
 * renders with a height-animated body (the harness primitive would mount and
 * unmount it, which cannot glide). The row opens only while this block is
 * the streaming tail and closes as soon as thinking ends 鈥?a later block,
 * or the assistant node settling 鈥?not when the rest of the reply is
 * still streaming.
 *
 * MEMOIZED, and that is the point: a long conversation keeps one of these per
 * reasoning block, and every reveal commit re-renders the transcript. Without
 * the memo, each of those blocks re-rendered with it — measured in the real
 * app, 82 collapsed blocks cost ~23ms of React work on EVERY commit, which
 * was the whole frame budget. Every prop is stable by construction (a string,
 * a boolean, a ref, or a memoized object), so an unchanged block now bails
 * out of the render entirely.
 */
const AnimatedReasoning = memo(function AnimatedReasoning({
  text,
  running,
  preset,
  thinkFold,
  motionReduced,
  logarithmicFade,
  shouldHoldBack,
  followSpeedCpsRef,
  followRevealScaleRef,
  snapAutoCollapse,
  eager = false,
  renderBody,
  t,
}: {
  text: string
  running: boolean
  preset: StreamSmoothingPreset
  /** Per-phase disclosure and expanded height for this reasoning block. */
  thinkFold: ThinkFoldPolicy
  motionReduced: boolean
  logarithmicFade: boolean
  shouldHoldBack: () => boolean
  followSpeedCpsRef?: { current: number } | undefined
  followRevealScaleRef?: { current: number } | undefined
  /** 0.1.x single rows snap the auto-close and let their follower absorb the step; on 0.2.x the collapse lands exactly at the ownership handoff, so it must glide. */
  snapAutoCollapse: boolean
  /** Whether this reasoning block belongs to the active or latest turn (for lazy translation gating). */
  eager?: boolean | undefined
  /**
   * Kernel seat for the expanded reasoning body, present only when a feature
   * other than the kernel's own default replaced
   * `conversation.chat.reasoning.body`. The takeover then renders that
   * contribution instead of its own body, so host-native translations and any
   * later reasoning-body feature keep working; the plugin's own display-layer
   * translation stays out of the way while it does.
   */
  renderBody?: ReasoningBodySeat | undefined
  t: AssistantProps['t']
}) {
  const reduced = motionReduced
  const [expanded, setExpanded] = useState(running && thinkFold.running === 'expanded')
  const [autoClosed, setAutoClosed] = useState(false)
  const summaryRef = useRef<HTMLSpanElement>(null)
  const fadeRootRef = useRef<HTMLDivElement>(null)
  // The custom thinking auto-scroll drives the SAME node as the logarithmic
  // fade, so it reuses that ref object rather than installing a second one
  // (a callback ref would re-attach on every render).
  const thinkBodyRef = fadeRootRef
  const localFadeSpeedRef = useRef(35)
  const fadeSpeedRef = followSpeedCpsRef ?? localFadeSpeedRef
  const userScrolledRef = useRef(false)
  // Latest "the live stream still owns this scroller" state. Tracked on every
  // render so the queued frame can re-read it: a stop or a collapse landing
  // between scheduling and the frame must not move the viewport.
  const followActiveRef = useRef(false)
  followActiveRef.current = running && expanded
  const commitAnchorRef = useRef<HTMLDivElement>(null)
  // The running鈫抐alse flip is the AUTO-close: it collapses instantly and the
  // follower's settle spring absorbs the height step. A later manual toggle
  // keeps the CSS glide.
  const displayed = useSmoothStreamContent(text, {
    // A collapsed body has no visible reveal work. Keep its full source in the
    // mounted subtree, but do not spend animation frames draining hidden text.
    enabled: running && expanded && !reduced,
    preset,
    // Fast long-thinking providers can exceed the aesthetic 600 cps pace.
    // Bound catch-up without turning each incoming batch into one huge paint.
    maxLiveLagChars: 512,
    shouldHoldBack,
    speedCpsRef: fadeSpeedRef,
    revealScaleRef: followRevealScaleRef,
    onRevealCommit: () => {
      if (followActiveRef.current) notifyFollowCommit(commitAnchorRef.current)
    },
  })
  const shown = running && expanded && !reduced ? displayed : text
  const [translation, setTranslation] = useState<{ key: string; text: string } | null>(null)
  const translationKeyRef = useRef<string>('')
  const inFlightRef = useRef<{ controller: AbortController; key: string } | null>(null)
  // A kernel feature owns the expanded body: draw it and leave translation to
  // it, because two translations in one reasoning row would disagree.
  const ownsBody = renderBody === undefined
  let enabled = true
  let lang = 'zh-CN'
  let mode = 'lazy'
  try {
    if (ownsBody && !running && typeof localStorage !== 'undefined') {
      enabled = localStorage.getItem('dsh-think-translate:think') !== 'false'
      lang = localStorage.getItem('dsh-think-translate:lang') || 'zh-CN'
      mode = localStorage.getItem('dsh-think-translate:mode') || 'lazy'
    }
  } catch {
    // Storage read errors fall back to defaults.
  }
  const cacheKey = `${lang}|${text}`
  // A settled block can change without a running phase; only show its own translation.
  const visibleTranslation = ownsBody && !running && enabled && translation?.key === cacheKey
    ? translation.text
    : null

  useEffect(() => {
    // A kernel feature owns the body; this plugin keeps no translation state of
    // its own for the block.
    if (!ownsBody) {
      setTranslation(null)
      translationKeyRef.current = ''
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
      return
    }
    // 1. Defer translation until the block settles to keep typewriter motion pure
    // and avoid flooding the backend with partial streaming text snapshots.
    if (running) {
      setTranslation(null)
      translationKeyRef.current = ''
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
      return
    }
    if (!text || !text.trim()) {
      setTranslation(null)
      translationKeyRef.current = ''
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
      return
    }
    if (!enabled) {
      setTranslation(null)
      translationKeyRef.current = ''
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
      return
    }

    // 2. Honor sibling plugin's translation timing modes:
    // - 'eager': translates all rows
    // - 'lazy' (default): translates latest/active row eagerly, waits for historical rows to expand
    // - 'expand': waits for any row to expand
    const shouldTranslate = mode === 'eager' || (mode === 'lazy' && eager) || expanded
    if (!shouldTranslate) {
      return
    }

    // Request ownership is independent of disclosure toggling: if already translated
    // or currently fetching the exact text, do not duplicate or abort in flight.
    if (translationKeyRef.current === cacheKey || inFlightRef.current?.key === cacheKey) return

    inFlightRef.current?.controller.abort()
    const controller = new AbortController()
    inFlightRef.current = { controller, key: cacheKey }

    // 3. Only commit the cache key once the request succeeds.
    fetch('/_xlate/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, target: lang }),
      signal: controller.signal,
    })
      .then(async res => (res.ok ? res.json() : null))
      .then(data => {
        if (controller.signal.aborted) return
        if (data && data.ok && !data.skipped && typeof data.text === 'string' && data.text.trim() && data.text !== text) {
          translationKeyRef.current = cacheKey
          setTranslation({ key: cacheKey, text: data.text })
        }
      })
      .catch(() => {
        // Fall back gracefully when the endpoint is inactive or unreachable.
      })
      .finally(() => {
        if (inFlightRef.current?.controller === controller) {
          inFlightRef.current = null
        }
      })
  }, [ownsBody, text, running, expanded, eager, enabled, lang, mode])

  useEffect(() => {
    return () => {
      inFlightRef.current?.controller.abort()
      inFlightRef.current = null
    }
  }, [])

  const summary = expanded ? '' : running
    ? latestLine(shown)
    : (visibleTranslation ? firstLine(visibleTranslation) : firstLine(text))
  useLogarithmicFade(fadeRootRef, logarithmicFade && !reduced && expanded, running, fadeSpeedRef)

  // Only the phase and its answer drive disclosure. Depending on the whole
  // policy would re-assert the answer when `height` alone changed, folding a
  // block the reader had just opened.
  const target = foldStateFor(thinkFold, running)
  useLayoutEffect(() => {
    // The policy, not the stream, owns disclosure at a phase flip: running and
    // settled each carry their own answer, so a block can open when its stream
    // starts and survive the flip. A manual toggle in between is never wrestled
    // back, because this effect only runs when the phase or its answer changes.
    setExpanded(target === 'expanded')
    // A policy-driven collapse is the automatic one: 0.1.x snaps it and lets
    // the follower absorb the height step instead of animating the track too.
    setAutoClosed(target === 'collapsed')
    if (running) {
      userScrolledRef.current = false
    }
    // A commit that changes this block's height must hand the follower its
    // correction in the SAME task, before the grown-but-uncompensated frame
    // can reach a paint.
    notifyFollowCommit(commitAnchorRef.current)
  }, [running, target])
  // A height-only change re-measures the block without touching disclosure.
  useLayoutEffect(() => {
    notifyFollowCommit(commitAnchorRef.current)
  }, [thinkFold.height])

  // The tail glide rides the SHARED document clock instead of a private rAF
  // chain; see useThinkTailGlide for why that matters.
  useThinkTailGlide({
    elementRef: thinkBodyRef,
    active: running && expanded,
    reduced,
    followActiveRef,
    userScrolledRef,
  })

  useEffect(() => {
    const el = thinkBodyRef.current
    if (el === null) return
    let isPointerDown = false
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        userScrolledRef.current = true
      } else if (e.deltaY > 0) {
        if (el.scrollHeight - el.scrollTop - el.clientHeight <= 30) {
          userScrolledRef.current = false
        }
      }
    }
    const onPointerDown = () => {
      isPointerDown = true
    }
    const onPointerUp = () => {
      isPointerDown = false
    }
    // The capped box is a window onto the reasoning, so text riding under its
    // top edge dissolves instead of being sliced by the boundary. Gated on the
    // scroll position: at rest the first line has to stay fully legible.
    const syncTopFade = () => {
      if (el.scrollTop > 1) el.dataset.scrolled = ''
      else delete el.dataset.scrolled
    }
    const onScroll = () => {
      syncTopFade()
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 30
      if (atBottom) {
        userScrolledRef.current = false
      } else if (isPointerDown) {
        userScrolledRef.current = true
      }
    }
    // The body can mount already scrolled (auto-follow pins it to the bottom).
    syncTopFade()
    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('pointerdown', onPointerDown, { passive: true })
    window.addEventListener('pointerup', onPointerUp, { passive: true })
    window.addEventListener('pointercancel', onPointerUp, { passive: true })
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      el.removeEventListener('scroll', onScroll)
    }
  }, [expanded])

  useEffect(() => {
    const element = summaryRef.current
    if (element === null) return
    element.scrollLeft = running ? element.scrollWidth - element.clientWidth : 0
  }, [running, summary])

  // The kernel renders its body Seat only inside an open disclosure, so the
  // contribution is mounted exactly there. While closed the takeover draws its
  // own smoothed text underneath (the collapsed track is fully clipped), which
  // keeps the height glide and leaves the feature unmounted — and therefore
  // untranslated — until the reader opens the block, exactly as the kernel's
  // own ReasoningRow leaves it.
  /**
   * Which body draws the reasoning.
   *
   * The Host's own body re-renders the WHOLE reasoning text on every reveal
   * commit. For a long reasoning block that is tens of thousands of
   * characters re-shaped by the browser on every frame: measured in the real
   * app, 8.4ms per commit at 17k characters and 45.8ms at 27k, with the
   * commit loop alone saturating the main thread and the frame time landing
   * at 65-120ms (8-15fps).
   *
   * The plugin's own body keeps a measured, frozen prefix and appends only
   * the characters that just arrived, so a commit touches the tail alone
   * (0.29ms measured). It is therefore the body that draws the block WHILE IT
   * STREAMS.
   *
   * The Host's body takes the block over once it settles: reading a finished
   * reasoning is where the Host's own rendering and its translation belong,
   * and that costs one render instead of one per frame.
   */
  const bodyRendererRef = useRef<'smooth' | 'host' | null>(null)
  const bodyRenderer = bodyRendererRef.current ?? (bodyRendererRef.current = readBodyRenderer())
  const liveOwnBody = running && expanded
  const hostedBody = useMemo(() => {
    if (!expanded || renderBody === undefined) return undefined
    if (liveOwnBody && bodyRenderer === 'smooth') return undefined
    return renderBody(shown, running)
  }, [expanded, renderBody, shown, running, liveOwnBody, bodyRenderer])
  reportHotPath(liveOwnBody && bodyRenderer === 'smooth' ? 'think.body.own' : 'think.body.host', 0)

  /**
   * Render+commit cost of this block.
   *
   * When the Host owns the reasoning body, the smoothed text is handed to it
   * whole, on every reveal commit. The time from the start of this render to
   * the layout effect that follows it covers the whole subtree — the Host's
   * renderer included — so it is the number that says whether the frame was
   * lost to React or to the browser.
   */
  const renderStartedAtRef = useRef(0)
  renderStartedAtRef.current = performance.now()
  useLayoutEffect(() => {
    reportHotPath('think.renderCommit', performance.now() - renderStartedAtRef.current)
  })

  // Preserve FollowHost's layout wrapper without mounting a second scroll owner.
  return (
    <div className={css.follow} ref={commitAnchorRef}>
      <div className={css.think} data-variant="think" data-state={running ? 'running' : 'ok'}>
        {running && <span className={css.visuallyHidden}>{t('row.running')}</span>}
        <AnimatedDisclosure
          rowClassName={css.thinkRow}
          leadingClassName={css.thinkLeading}
          titleClassName={css.thinkTitle}
          chevronClassName={css.thinkChevron}
          icon={<IconThink size={14} />}
          // `message.think` is not in the `conversation` key union this prop is
          // typed with: no Harness version owns it there. On 0.1.5+ it lives in
          // the `chat` namespace, and on older builds only this plugin's own
          // fallback dictionary has it. The layered lookup installed in
          // index.ts resolves it either way, so the cast widens the key domain
          // rather than skipping a lookup. No hardcoded label and no
          // `<html lang>` sniffing: a key that resolves nowhere shows the key,
          // which the locale routing test catches.
          title={(t as unknown as (key: string) => string)('message.think')}
          open={expanded}
          onToggle={() => {
            setAutoClosed(false)
            setExpanded(value => !value)
          }}
          // The auto-close at stream end snaps on 0.1.x (no grid-track
          // animation): the single row's follower absorbs the height step
          // through the compositor, so animating the track too would
          // double-animate the collapse. On 0.2.x the collapse lands exactly
          // at the ownership handoff with nothing left to absorb it, so the
          // track itself glides and the floor retreats gradually instead of
          // teleporting. Manual toggles while streaming keep the glide.
          bodyTransition={!autoClosed || !snapAutoCollapse}
          collapsedContent={(
            <>
              <span className={css.thinkSeparator} aria-hidden />
              <span ref={summaryRef} className={css.thinkSummary} data-follow-end={running || undefined}>{summary}</span>
            </>
          )}
        >
          <div
            ref={fadeRootRef}
            className={css.thinkBody}
            data-unbounded={thinkFold.height === 'full' || undefined}
          >
            {/*
             * A collapsed body renders as ONE text node.
             *
             * The body is invisible while collapsed, so nothing about it is
             * seen — but a long conversation keeps one of these per reasoning
             * block, and a rendered body is dozens of elements each. Measured
             * in the real app, 213 reasoning bodies left ~14k nodes in the
             * document, and React reconciled every one of them on every reveal
             * commit: the frame's React commit alone measured 20ms.
             *
             * The FULL source text stays in the collapsed body: selecting it,
             * copying it and finding it in the page all keep working, and the
             * collapsed subtree is skipped by the renderer anyway
             * (`content-visibility: hidden`), so the text costs memory but no
             * layout.
             */
             !expanded ? (
              <>{shown}</>
            ) : hostedBody !== undefined ? (
              hostedBody
            ) : visibleTranslation ? (
              <>
                <div className={css.thinkTranslation}>{visibleTranslation}</div>
                <details className={css.thinkOriginal}>
                  <summary className={css.thinkOriginalSummary}>
                    {(t as unknown as (key: string) => string)('message.original')}
                  </summary>
                  <div className={css.thinkOriginalBody}><ThinkBodyText shown={shown} /></div>
                </details>
              </>
            ) : (
              <ThinkBodyText shown={shown} />
            )}
          </div>
        </AnimatedDisclosure>
      </div>
    </div>
  )
})

/**
 * Assistant node renderer for the typewriter overlay. Text observed while
 * streaming is revealed by the smoother through the Harness Markdown
 * renderer at a rate that tracks arrival. Reasoning blocks keep the
 * built-in Think disclosure and only receive a smoothed text feed; the
 * outer node owns conversation-port follow through both streaming and the
 * final text drain. Keeping one owner avoids a lifecycle handoff that would
 * reopen and later retire a second runway. The FPS guard holds offscreen
 * reveals when the frame rate is degraded. Settled text renders with the full
 * Markdown pipeline.
 */
export const TypewriterAssistantNodeView = memo(function TypewriterAssistantNodeView({
  mode: _mode = DEFAULT_STREAM_CONFIG.mode,
  preset = DEFAULT_STREAM_CONFIG.preset,
  revealCharsPerSec: _revealCharsPerSec = DEFAULT_STREAM_CONFIG.revealCharsPerSec,
  scrollSpeedPxPerSec: _scrollSpeedPxPerSec = DEFAULT_STREAM_CONFIG.scrollSpeedPxPerSec,
  maxScrollSpeedPxPerSec: _maxScrollSpeedPxPerSec = DEFAULT_STREAM_CONFIG.maxScrollSpeedPxPerSec,
  thinkFold = DEFAULT_THINK_FOLD,
  turnFold = DEFAULT_TURN_FOLD,
  logarithmicFade = DEFAULT_STREAM_SETTINGS.logarithmicFade,
  controlScroll = true,
  motionPreference = DEFAULT_STREAM_SETTINGS.motionPreference,
  node,
  groupPart,
  useTurnData,
  openFile,
  loadImage,
  fileMentions,
  turnProcess,
  renderReasoningBody,
  t,
}: AssistantProps & {
  /**
   * dsh 0.2.x row split for one assistant step: the flow mounts the node
   * twice — once with `groupPart: 'reasoning'` (reasoning blocks only) and
   * once with `groupPart: 'response'` (everything else). Absent on 0.1.x,
   * where the step renders as a single row; the pinned type predates the
   * field, so it is declared here and erased at compile time.
   */
  groupPart?: 'reasoning' | 'response' | undefined
  /**
   * Kernel reasoning-body seat, supplied by the takeover only when the
   * kernel's own default was replaced at `conversation.chat.reasoning.body`
   * (see `index.ts`). Absent on older kernels, on the shadow fallback that
   * declares no children, and whenever the default still owns the slot; the
   * renderer then keeps full ownership of the reasoning body.
   */
  renderReasoningBody?: ReasoningBodySeat | undefined
  mode?: StreamMode
  preset?: StreamSmoothingPreset
  revealCharsPerSec?: number
  scrollSpeedPxPerSec?: number
  maxScrollSpeedPxPerSec?: number
  thinkFold?: ThinkFoldPolicy
  /** Whether the plugin overrides the kernel's Turn-process fold. */
  turnFold?: FoldOverride
  logarithmicFade?: boolean
  controlScroll?: boolean
  motionPreference?: StreamMotionPreference
}) {
  const data = node.data
  const streaming = data.status === 'running'
  // How often this node view actually renders. A long conversation keeps one
  // per assistant turn, so if this count tracks the reveal commits rather
  // than staying at a handful, the memo is not holding — and every one of
  // them is React work in the frame.
  reportHotPath('node.render', 0)
  // dsh 0.2.x mounts the assistant step twice with a `groupPart` split: the
  // `reasoning` row carries the reasoning blocks and the `response` row the
  // rest. Mirrors the built-in AssistantMarkdown filter so the takeover does
  // not render every block in both rows (which duplicated each reasoning
  // paragraph in the transcript on 0.2.x).
  //
  // MEMOIZED: the filtered array was a new object on every render, so
  // everything downstream of it — the announcement text, the live region, the
  // block loop — was rebuilt for every assistant node on every reveal commit.
  const blocks = useMemo(
    () => data.blocks.filter(block => belongsToFlowPart(block, groupPart)),
    [data.blocks, groupPart],
  )
  // dsh 0.2.x mounts this view twice on the same conversation scrollport —
  // the reasoning row above and the response row below. Handing the port to
  // whichever row carries the streaming tail still left the think phase
  // jumpy: while reasoning streamed, the reasoning-row host owned the port
  // from a mid-transcript anchor (the empty response row and the turn status
  // render below it), and the viewport hopped upward as the glide steered
  // toward positions its bottom-row tuning does not describe. The response
  // row is the geometric bottom row for the whole turn, so owning it from
  // the first streamed block reproduces the 0.1.x single-row configuration
  // the glide was tuned for: think growth happens above the anchor, the
  // text reveal grows inside it, and ownership never flips mid-turn. The
  // reasoning row never touches the port — its think box paces its own
  // reveal and auto-scrolls internally. 0.1.x mounts a single row
  // (groupPart undefined) and keeps the previous behavior.
  const rowOwnsPort = groupPart !== 'reasoning'
  const reduced = useMotionReduced(motionPreference)
  // The Host's completion-fold decision for THIS node's inline reasoning:
  // only the answer step folds, only in compact-transcript mode, and only
  // once the turn has closed (foldable implies it). Mirrors the built-in
  // assistant renderer so the takeover keeps the official behavior.
  // The kernel opens a live Turn's process unconditionally and ignores
  // `setOpen` until the Turn closes, so applying the override while streaming
  // would burn the once-per-Turn chance without saving anything. Wait for the
  // Turn itself to close: an intermediate step settling is not a closed Turn.
  const turnClosed = (node.location.kind === 'turn' || node.location.kind === 'step')
    && node.location.turn.status === 'closed'
  // One override per Turn and per mounted answer row: the answer is saved the
  // first time this closed Turn is foldable, and a later manual fold is never
  // taken back while the row stays mounted.
  const syncedTurnRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (turnFold === 'follow' || !turnClosed) return
    // A split kernel renders one answer step as a reasoning row and a response
    // row with the same `data.step`; only the response row answers for it, or
    // the second one would re-apply over a manual fold.
    if (groupPart === 'reasoning') return
    if (turnProcess === undefined || !turnProcess.foldable) return
    // A sibling row of the same Turn (an earlier step added by a historical
    // page) must not answer either.
    if (data.step !== (turnProcess.spec.answerStep ?? 0)) return
    if (syncedTurnRef.current === data.turn) return
    syncedTurnRef.current = data.turn
    // Always save, even when `open` already matches: an unstored open is the
    // kernel's temporary default, which the next input may fold back.
    turnProcess.setOpen(turnFold === 'expanded')
  }, [turnFold, turnClosed, groupPart, turnProcess, data.turn, data.step])
  const reasoningHidden = turnProcess !== undefined
    && turnProcess.foldable
    && turnProcess.spec.answerStep === data.step
    && turnProcess.spec.inlineReasoning
    && !turnProcess.open
  const revealProcess = useCallback(() => { turnProcess?.setOpen(true) }, [turnProcess])
  const { ref: guardRef, shouldHoldBack } = useFpsGuard(streaming)
  const rootSpeedRef = useRef(35)
  const rootRevealedCharsRef = useRef(0)
  const rootRevealScaleRef = useRef(1)
  const previousStreamingRef = useRef(streaming)
  const [textRevealActive, setTextRevealActive] = useState(false)
  const completionCandidate = !streaming
    && previousStreamingRef.current
    && blocks.some(block => block.kind === 'text' && block.text.trim() !== '')
  useLayoutEffect(() => {
    previousStreamingRef.current = streaming
  }, [streaming])
  const updateTextRevealActivity = useCallback((active: boolean): void => {
    setTextRevealActive(previous => previous === active ? previous : active)
  }, [])
  const reasoningTailIndex = streaming && blocks[blocks.length - 1]?.kind === 'reasoning'
    ? blocks.length - 1
    : -1
  const reasoningOwnsSpeed = reasoningTailIndex !== -1
  const rootPredictiveRef = useRef(false)
  const previousReasoningTailRef = useRef(-1)
  if (reasoningTailIndex !== previousReasoningTailRef.current) {
    // Think growth is already paced by its own text reveal. Opening additional
    // speculative runway here exposes that runway as an empty gap above the
    // fixed turn status, especially when reasoning arrives in fast bursts.
    // The follower still smooths real height growth within the measured gap
    // and catches up any unsafe remainder in the same frame.
    rootPredictiveRef.current = false
    if (!reasoningOwnsSpeed) rootSpeedRef.current = 35
    previousReasoningTailRef.current = reasoningTailIndex
  }
  const updateTextPrediction = useMemo(
    () => (predictive: boolean): void => { rootPredictiveRef.current = predictive },
    [],
  )
  const turn = node.location.kind === 'turn' || node.location.kind === 'step'
    ? node.location.turn
    : undefined
  const tail = useTurnData('turn-tail')
  const owner = useMemo<TurnTailOwnerProps | undefined>(() => {
    if (turn?.status !== 'closed' || data.finalNode === undefined) return undefined
    if (tail?.closing?.finalNode.seq !== data.finalNode.seq) return undefined
    return { turn, seq: data.finalNode.seq, openFile }
  }, [data.finalNode, openFile, tail, turn])
  const isLatest = !streaming
    && data.finalNode !== undefined
    && tail?.closing?.finalNode.seq === data.finalNode.seq
  const eager = streaming || isLatest
  const mentions = useMemo(
    () => owner === undefined ? undefined : fileMentions(owner),
    [fileMentions, owner],
  )
  const markdownLabels = useMemo(() => ({
    code: { copyLabel: t('copy'), copiedLabel: t('copied') },
    footnotes: t('markdown.footnotes'),
  }), [t])
  const imageLoader: ImageLoader = loadImage ?? (async () => {
    throw new Error(t('image.serviceUnavailable'))
  })
  const hasVisible = streaming
    || data.status === 'interrupted'
    || blocks.some(block => block.kind !== 'tool-call')
  if (!hasVisible) return null
  // The live region announces the reply as it arrives, so it needs the whole
  // text of this node. Building it is O(the reply's length) — and it was
  // built for EVERY assistant node on EVERY reveal commit, which in a long
  // conversation meant rebuilding the whole transcript's text each frame.
  const announcementText = useMemo(
    () => blocks
      .filter(block => block.kind === 'text')
      .map(block => block.text)
      .join('\n'),
    [blocks],
  )
  // 0.2.x reasoning rows see a blocks array filtered to reasoning only, so
  // `index === last` stays true while a later tool-call or text block runs in
  // the same step — the disclosure then waits for the whole step to settle
  // before snapping shut, and that late full-height collapse jumps the page.
  // Tail-ness must be judged against the ORIGINAL step blocks: any later
  // block of any kind closes the think box promptly, exactly as the 0.1.x
  // single-row layout did by construction.
  const stepTailIsReasoning = data.blocks[data.blocks.length - 1]?.kind === 'reasoning'

  const rendered: ReactNode[] = []
  const last = blocks.length - 1
  let lastFollow = -1
  let lastText = -1
  for (let index = 0; index < blocks.length; index += 1) {
    const kind = blocks[index]?.kind
    if (kind === 'text' || kind === 'reasoning') lastFollow = index
    if (kind === 'text') lastText = index
  }
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]
    if (block === undefined) continue
    switch (block.kind) {
      case 'text':
        if (!streaming && block.text.trim() === '') break
        rendered.push(
          <AnimatedMarkdownText
            key={index}
            text={block.text}
            labels={markdownLabels}
            fileMentions={mentions}
            streaming={streaming}
            logarithmicFade={logarithmicFade && data.status !== 'interrupted'}
            motionReduced={reduced}
            followSpeedCpsRef={index === lastFollow ? rootSpeedRef : undefined}
            followRevealedCharsRef={index === lastFollow ? rootRevealedCharsRef : undefined}
            followRevealScaleRef={index === lastFollow ? rootRevealScaleRef : undefined}
            onPredictiveChange={index === lastFollow ? updateTextPrediction : undefined}
            onRevealActivityChange={index === lastText ? updateTextRevealActivity : undefined}
            preset={preset}
            shouldHoldBack={shouldHoldBack}
          />,
        )
        break
      case 'reasoning':
        rendered.push(
          <FoldableReasoning key={index} hidden={reasoningHidden} reveal={revealProcess}>
            <AnimatedReasoning
              text={block.text}
              running={streaming && index === last && (groupPart !== 'reasoning' || stepTailIsReasoning)}
              preset={preset}
              thinkFold={thinkFold}
              logarithmicFade={logarithmicFade && data.status !== 'interrupted'}
              motionReduced={reduced}
              shouldHoldBack={shouldHoldBack}
              followSpeedCpsRef={reasoningOwnsSpeed && index === last ? rootSpeedRef : undefined}
              followRevealScaleRef={reasoningOwnsSpeed && index === last ? rootRevealScaleRef : undefined}
              snapAutoCollapse={groupPart === undefined}
              eager={eager}
              renderBody={renderReasoningBody}
              t={t}
            />
          </FoldableReasoning>,
        )
        break
      case 'image': {
        const start = index
        const group = [block]
        while (index + 1 < blocks.length) {
          const next = blocks[index + 1]
          if (next === undefined || next.kind !== 'image') break
          group.push(next)
          index += 1
        }
        rendered.push(
          <ImageGallery key={start} images={group} load={imageLoader} align="start" labels={imageLabels(t)} />,
        )
        break
      }
      case 'tool-call':
        break
      case 'other':
        rendered.push(
          <JsonBlock
            key={index}
            label={t('message.unknownBlock')}
            payload={block.block}
            truncatedLabel={total => t('json.truncated', { total })}
          />,
        )
        break
    }
  }

  return (
    <div ref={guardRef} className={css.root} data-streaming={streaming || undefined}>
      <StreamAnnouncement text={announcementText} active={streaming && !reduced} />
      <FollowHost
        // The status can close before its final text arm drains. Retain this
        // same owner across that boundary; the candidate bridges the one
        // layout commit before the child reports its live reveal state.
        active={!reduced && (streaming || completionCandidate || textRevealActive)}
        speedCpsRef={rootSpeedRef}
        revealedCharsRef={rootRevealedCharsRef}
        revealScaleRef={rootRevealScaleRef}
        predictiveRef={rootPredictiveRef}
        controlScroll={controlScroll && rowOwnsPort}
      >
        <div className={css.body}>
          {rendered}
          {data.status === 'interrupted' && <span className={css.stopped}>{t('message.stopped')}</span>}
        </div>
      </FollowHost>
    </div>
  )
})
