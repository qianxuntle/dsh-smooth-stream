import {
  createSendFlight, SEND_FLIGHT_MS, SEND_REVEAL_OFFSET,
  type FlightBox, type FlightSample,
} from './sendFlightGeometry.ts'

/**
 * Send the composed message out of the input box and into its bubble.
 * The capsule starts as the composer's own box and ends as the sent bubble, so
 * its visible width, height, and position share one animation. The right edge
 * crosses only the few pixels between composer and bubble, while the left edge
 * follows the demo's arc across the row. The visual stays in the scrolling flow.
 */

const FRAME_SAMPLES = 64
const MAX_FLIGHT_RADIUS = 24
const WRAP_FADE_MS = 90
const WRAP_LINE_EPS = 1
const ECHO_TTL_MS = 5000
const COMPOSER_DROP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const ROW_SELECTOR = '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-submission-echo], [data-pending-steering]'
// How much of the message the flying text carries. The bubble shows all of it,
// so a cap that is much shorter than a real message is visible at handoff;
// line breaking is cheap next to the send
// commit this runs on, so the cap only has to bound a pathological paste.
const TEXT_LIMIT = 4096

export interface SmoothMessageSendOptions {
  enabled?: () => boolean
  motionPreference?: () => 'auto' | 'force-smooth' | 'force-reduced'
  subscribe?: (listener: () => void) => () => void
}

interface PendingEcho {
  text: string
  at: number
  motion?: FunnelMotion
}

interface FunnelMotion {
  readonly target: HTMLElement
  readonly duration: number
  readonly ghost: HTMLElement
  readonly label: HTMLElement
  readonly animation: Animation
  readonly reveal: Animation
  stop(): void
  retarget(bubble: HTMLElement, phase: number): FunnelMotion | undefined
}

function reducedMotion(preference: 'auto' | 'force-smooth' | 'force-reduced'): boolean {
  if (preference !== 'auto') return preference === 'force-reduced'
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

function paintedBubble(row: HTMLElement): HTMLElement | undefined {
  const semantic = row.querySelector<HTMLElement>('[data-message-bubble]')
  if (semantic !== null) return semantic
  return [...row.querySelectorAll<HTMLElement>('div')].find(element =>
    [...element.classList].some(name => name === 'bubble' || name.endsWith('_bubble')))
}

function rowsAdded(node: HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = []
  if (node.matches(ROW_SELECTOR)) rows.push(node)
  rows.push(...node.querySelectorAll<HTMLElement>(ROW_SELECTOR))
  return rows
}

function sanitizeVisual(ghost: HTMLElement): void {
  ghost.removeAttribute('id')
  ghost.setAttribute('aria-hidden', 'true')
  ghost.setAttribute('inert', '')
  if (ghost.hasAttribute('tabindex')) ghost.setAttribute('tabindex', '-1')
  for (const name of ['data-chat-flow', 'data-chat-flow-key', 'data-chat-flow-kind', 'data-submission-echo', 'data-pending-steering']) {
    ghost.removeAttribute(name)
  }
}

/** Copy only the paint that would otherwise disappear outside the Host row. */
function visualBubble(source: HTMLElement, width: number, height: number): HTMLElement {
  // The funnel is only the painted surface. Cloning rich message content here
  // would block the send commit on a long prompt before animation can start.
  const ghost = source.cloneNode(false) as HTMLElement
  sanitizeVisual(ghost)
  ghost.setAttribute('data-smooth-funnel-visual', '')
  const paint = getComputedStyle(source)
  for (const property of [
    'border-radius', 'border-color',
    'border-style', 'border-width', 'box-shadow', 'font-family', 'font-size',
    'font-weight', 'line-height', 'letter-spacing', 'text-align',
  ]) {
    const value = paint.getPropertyValue(property)
    if (value !== '') ghost.style.setProperty(property, value)
  }
  const style = ghost.style
  style.position = 'fixed'
  style.width = `${width}px`
  style.height = `${height}px`
  style.maxWidth = 'none'
  style.boxSizing = 'border-box'
  style.overflow = 'hidden'
  style.whiteSpace = 'nowrap'
  style.margin = '0'
  style.pointerEvents = 'none'
  style.zIndex = '1000'
  style.transformOrigin = 'right center'
  style.padding = '0'
  // This absolutely positioned visual must not invalidate the transcript's
  // layout when its animated box changes size.
  style.contain = 'layout paint'
  style.willChange = 'left, top, width, height, opacity'
  return ghost
}

/**
 * The text half of the capsule. It lives inside the painted bubble so Host
 * themes and Chromium's automatic darkening paint its text against the same
 * background. The text starts at the capsule's visible left edge by layout.
 */
function visualLabel(source: HTMLElement): HTMLElement {
  const label = document.createElement('div')
  const paint = getComputedStyle(source)
  label.setAttribute('data-smooth-funnel-label', '')
  label.setAttribute('aria-hidden', 'true')
  label.setAttribute('inert', '')
  const text = document.createElement('span')
  text.setAttribute('data-smooth-funnel-text', '')
  text.textContent = source.textContent?.slice(0, TEXT_LIMIT) ?? ''
  text.style.display = 'inline-block'
  text.style.willChange = 'width'
  label.append(text)
  const style = label.style
  style.position = 'absolute'
  style.boxSizing = 'border-box'
  style.overflow = 'visible'
  style.fontFamily = paint.fontFamily
  style.fontSize = paint.fontSize
  style.fontWeight = paint.fontWeight
  style.lineHeight = paint.lineHeight
  style.letterSpacing = paint.letterSpacing
  style.whiteSpace = paint.whiteSpace
  style.margin = '0'
  style.pointerEvents = 'none'
  style.zIndex = '1'
  return label
}

/**
 * Lay the flying text out in the box it is landing in.
 *
 * The capsule hands the text to the native bubble at the end of the flight, so the
 * line breaks the user watches on the way in have to be the ones the bubble ends
 * up with. Measuring against the composer instead — or, as this used to, pinning
 * `white-space: pre` so it could not wrap at all — sent a long message down the
 * whole flight as one 2000px line that only folded into the bubble's real lines
 * while it was already fading out, which read as the text snapping into place
 * only at the very end.
 *
 * The bubble's padding, border and wrapping rules are copied so the breaks match
 * it exactly. The text is anchored at the top-left of that box, which is where
 * the capsule's visible box arrives, so the bubble takes over without a move.
 */
function layoutText(label: HTMLElement, width: number, paint: CSSStyleDeclaration): void {
  const text = label.querySelector<HTMLElement>('[data-smooth-funnel-text]')
  if (text === null) return
  const style = text.style
  style.width = `${width}px`
  style.boxSizing = 'border-box'
  style.padding = paint.padding === '' ? '0' : paint.padding
  // Kept for its space only: the ghost already paints the bubble's border, and a
  // border without a style draws nothing.
  style.borderWidth = paint.borderWidth
  style.whiteSpace = paint.whiteSpace
  style.wordBreak = paint.wordBreak
  style.overflowWrap = paint.overflowWrap
}

/** Round visible dimensions the same way as the demo's capsule. */
function rounded(value: number): number {
  return Math.round(Math.max(0, value) * 100) / 100
}

function roundedOffset(value: number): number {
  return Math.round(value * 100) / 100
}

function topLeftRadius(element: HTMLElement, width: number, height: number): number {
  const value = getComputedStyle(element).borderTopLeftRadius
  const numeric = Number.parseFloat(value)
  if (!Number.isFinite(numeric)) return 0
  const limit = Math.min(width, height) / 2
  return Math.max(0, Math.min(value.includes('%') ? height * numeric / 100 : numeric, limit))
}

function radiusAt(start: number, end: number, time: number, width: number, height: number): number {
  // CSS scales corner radii down when they cannot fit the box. Clamp both axes
  // together first so a short capsule never turns a circular corner into an oval.
  return Math.max(0, Math.min(MAX_FLIGHT_RADIUS, width / 2, height / 2,
    start + (end - start) * time))
}

/** Match a visible width back to the sampled flight after a Host render stall. */
function phaseAtWidth(sampleAt: (time: number) => FlightSample, width: number, fallback: number): number {
  const start = sampleAt(0).width
  const end = sampleAt(1).width
  if (start - end < 1) return fallback
  let lo = 0, hi = 1
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2
    if (sampleAt(mid).width > width) lo = mid
    else hi = mid
  }
  return Math.max(0, Math.min(1, (lo + hi) / 2))
}

/**
 * Capsule opacity: opaque for the whole flight, then a linear dissolve across the
 * same window in which the native bubble appears.
 *
 * The demo's three handoffs (repro/bubble-path-demo.html) are a hard `cut`, a
 * `crossfade` whose composite dips to 0.75, and this one. A cut only reads as
 * seamless when the capsule's last frame is pixel-identical to the bubble, so any
 * residue — a reflowed line, a radius the ghost did not copy, a different paint —
 * shows up as the bubble snapping into place one frame after the flight looked
 * finished. Dissolving the capsule over a bubble that is already fully opaque
 * keeps the composite at 1 and carries no step.
 *
 * `phase` continues an interrupted flight, so a retarget mid-dissolve keeps the
 * opacity it had reached instead of flashing back to opaque.
 */
export function ghostOpacityAt(time: number, phase: number, revealAt = SEND_REVEAL_OFFSET): number {
  const absolute = phase + (1 - phase) * time
  if (absolute <= revealAt) return 1
  return Math.max(0, 1 - (absolute - revealAt) / (1 - revealAt))
}

/** Animate the visible box itself so its text cannot lag behind a separate clip. */
function funnelFrames(
  sampleAt: (time: number) => FlightSample,
  anchorRect: DOMRect, startRadius: number, endRadius: number, phase: number,
): Keyframe[] {
  const frames: Keyframe[] = []
  for (let i = 0; i <= FRAME_SAMPLES; i++) {
    const time = i / FRAME_SAMPLES
    const sample = sampleAt(time)
    frames.push({
      offset: time,
      left: `${rounded(sample.x - anchorRect.left)}px`,
      top: `${rounded(sample.y - anchorRect.top)}px`,
      width: `${rounded(sample.width)}px`,
      height: `${rounded(sample.height)}px`,
      borderRadius: `${rounded(radiusAt(startRadius, endRadius, time, sample.width, sample.height))}px`,
      opacity: ghostOpacityAt(time, phase),
    })
  }
  return frames
}

/** The one-line capsule can move and resize entirely on the compositor. */
function compositorFrames(
  sampleAt: (time: number) => FlightSample, target: DOMRect,
  startRadius: number, endRadius: number, phase: number,
): Keyframe[] {
  const frames: Keyframe[] = []
  for (let i = 0; i <= FRAME_SAMPLES; i++) {
    const time = i / FRAME_SAMPLES
    const sample = sampleAt(time)
    const scaleX = sample.width / target.width
    const scaleY = sample.height / target.height
    const radius = radiusAt(startRadius, endRadius, time, sample.width, sample.height)
    frames.push({ offset: time,
      transform: `translate3d(${roundedOffset(sample.x - target.left)}px, ${roundedOffset(sample.y - target.top)}px, 0) scale(${rounded(sample.width / target.width)}, ${rounded(sample.height / target.height)})`,
      borderRadius: `${rounded(radius / scaleX)}px / ${rounded(radius / scaleY)}px`,
      opacity: ghostOpacityAt(time, phase),
    })
  }
  return frames
}

/** Counter the capsule's scale so the one-line text keeps its native size. */
function counterScaleFrames(
  sampleAt: (time: number) => FlightSample, target: DOMRect,
): Keyframe[] {
  const frames: Keyframe[] = []
  for (let i = 0; i <= FRAME_SAMPLES; i++) {
    const time = i / FRAME_SAMPLES
    const sample = sampleAt(time)
    frames.push({ offset: time,
      transform: `scale(${rounded(target.width / sample.width)}, ${rounded(target.height / sample.height)})`,
    })
  }
  return frames
}

function singleLineBubble(paint: CSSStyleDeclaration, targetHeight: number): boolean {
  const lineHeight = Number.parseFloat(paint.lineHeight)
    || (Number.parseFloat(paint.fontSize) || 14) * 1.2
  const verticalChrome = (Number.parseFloat(paint.paddingTop) || 0)
    + (Number.parseFloat(paint.paddingBottom) || 0)
    + (Number.parseFloat(paint.borderTopWidth) || 0)
    + (Number.parseFloat(paint.borderBottomWidth) || 0)
  return targetHeight <= verticalChrome + lineHeight + 4
}

/** Let the line count grow only when the capsule can contain the next line. */
interface WrapStep { width: number; lines: number }
interface WrapPlan { steps: WrapStep[]; padY: number; lineHeight: number; startWidth: number; finalWidth: number }

/** Measure the real bubble's line breaks once before starting the flight. */
function measureWrap(
  text: HTMLElement, paint: CSSStyleDeclaration, anchor: HTMLElement,
  startWidth: number, finalWidth: number, targetHeight: number,
): WrapPlan | undefined {
  if (text.textContent === '' || startWidth <= finalWidth + 1) return undefined
  // A one or two character bubble already fits its intrinsic width. The
  // range-based wrap probe forces layout twice (and again on echo retarget),
  // which is especially expensive in a long Codex conversation.
  if (text.textContent !== null && text.textContent.length <= 2 && !/[\r\n]/.test(text.textContent)) return undefined
  // The native bubble already has its final layout. If it fits one line, a
  // ruler cannot discover any wrap transition during the flight.
  if (singleLineBubble(paint, targetHeight)) return undefined
  const ruler = text.cloneNode(true) as HTMLElement
  ruler.style.position = 'absolute'
  ruler.style.left = '0'
  ruler.style.top = '0'
  ruler.style.visibility = 'hidden'
  ruler.style.pointerEvents = 'none'
  ruler.style.transform = 'none'
  ruler.style.fontFamily = paint.fontFamily
  ruler.style.fontSize = paint.fontSize
  ruler.style.fontWeight = paint.fontWeight
  ruler.style.lineHeight = paint.lineHeight
  ruler.style.letterSpacing = paint.letterSpacing
  ruler.style.textAlign = paint.textAlign
  ruler.style.width = `${startWidth}px`
  anchor.appendChild(ruler)
  const range = document.createRange()
  const cache = new Map<number, number>()
  const lineAt = (width: number): number => {
    const key = Math.round(width)
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    ruler.style.width = `${key}px`
    range.selectNodeContents(ruler)
    const rects = [...range.getClientRects()].filter(rect => rect.height > 0)
    const lines = Math.max(1, rects.length)
    cache.set(key, lines)
    return lines
  }
  try {
    if (typeof range.getClientRects !== 'function') return undefined
    const widest = Math.max(startWidth, finalWidth)
    const startLines = lineAt(widest)
    const finalLines = lineAt(finalWidth)
    const steps: WrapStep[] = []
    let previousLines = startLines
    // Find each transition by bisection instead of the demo's 400 full scans.
    for (let desired = startLines + 1; desired <= finalLines; desired++) {
      let lo = Math.ceil(finalWidth), hi = Math.floor(widest)
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (lineAt(mid) >= desired) lo = mid
        else hi = mid - 1
      }
      const lines = lineAt(lo)
      if (lines <= previousLines) continue
      steps.push({ width: Math.max(finalWidth, lo), lines })
      previousLines = lines
    }
    const lineHeight = Number.parseFloat(paint.lineHeight)
      || (Number.parseFloat(paint.fontSize) || 14) * 1.2
    return {
      steps,
      padY: (Number.parseFloat(paint.paddingTop) || 0) + (Number.parseFloat(paint.paddingBottom) || 0),
      lineHeight, startWidth: widest, finalWidth,
    }
  } finally {
    range.detach?.()
    ruler.remove()
  }
}

function wrapWidthAt(sample: FlightSample, time: number, plan: WrapPlan | undefined): number {
  if (plan === undefined) return sample.width
  if (time >= 1) return plan.finalWidth
  const allowed = Math.max(1, Math.floor(
    (sample.height - plan.padY - WRAP_LINE_EPS) / plan.lineHeight))
  let width = plan.startWidth
  for (const step of plan.steps) {
    if (step.lines <= allowed) width = step.width
    else break
  }
  return Math.max(0, Math.min(width, sample.width))
}

export function revealFrames(phase: number, revealAt = SEND_REVEAL_OFFSET): Keyframe[] {
  const revealOffset = (revealAt - phase) / (1 - phase)
  // The bubble is fully opaque the instant the capsule starts dissolving: the
  // opaque capsule covers it until then, so there is nothing to fade from, and
  // the two never blend (a crossfade would dip the composite to 0.75).
  const startOpacity = phase < revealAt ? 0 : 1
  const frames: Keyframe[] = [{ opacity: startOpacity, offset: 0 }]
  if (revealOffset > 0 && revealOffset < 1) frames.push({ opacity: 0, offset: revealOffset })
  frames.push({ opacity: 1, offset: 1 })
  return frames
}

/**
 * One native bubble and one visual. The visual is the composer's box that
 * contracts onto the bubble, and it always lives inside the scrolling flow so
 * the transcript keeps it anchored while the flight is in the air.
 */
function startMotion(
  bubble: HTMLElement, row: HTMLElement,
  onDone: (motion: FunnelMotion) => void,
  continuation?: { ghost: HTMLElement; label: HTMLElement; width: number; height: number; right: number; top: number; ms: number; phase: number },
  ensureFlowPosition?: (flow: HTMLElement) => void,
  submittedOrigin?: DOMRect,
  submittedRadius?: number,
): FunnelMotion | undefined {
  // Attachment-only messages carry no text, but they still get the flight: the
  // capsule is the bubble's paint and an empty label is a valid capsule. Bailing
  // on empty text used to leave image-only sends with no animation at all.
  if (typeof bubble.animate !== 'function') return undefined
  const target = bubble.getBoundingClientRect()
  const composer = document.querySelector<HTMLElement>('[data-composer-card], [data-composer-input]')
  const origin = continuation === undefined && submittedOrigin !== undefined
    ? submittedOrigin : composer?.getBoundingClientRect()
  if (target.width <= 0 || origin === undefined || origin.width <= 0 || origin.height <= 0) return undefined
  const flow = row.closest<HTMLElement>('[data-chat-flow]')
  if (flow === null) return undefined
  ensureFlowPosition?.(flow)
  const anchor: HTMLElement = flow
  const anchorRect = anchor.getBoundingClientRect()
  // The demo starts at the complete composer card, including its 16px gutters.
  // Its overlay is anchored to the flow, but may extend past the content column.
  const fromWidth = continuation?.width ?? origin.width
  const fromHeight = continuation?.height ?? origin.height
  if (!Number.isFinite(fromWidth) || fromWidth <= 0 || !Number.isFinite(fromHeight) || fromHeight <= 0) {
    return undefined
  }
  const ghost = continuation?.ghost ?? visualBubble(bubble, fromWidth, fromHeight)
  ghost.style.position = 'absolute'
  if (ghost.parentElement !== anchor) anchor.appendChild(ghost)
  const boxLeft = target.left - anchorRect.left
  const boxTop = target.top - anchorRect.top
  ghost.style.left = `${boxLeft}px`
  ghost.style.top = `${boxTop}px`
  ghost.style.width = `${target.width}px`
  ghost.style.height = `${target.height}px`
  const fromRight = continuation?.right ?? origin.right
  const fromTop = continuation?.top ?? origin.top
  const from: FlightBox = {
    left: fromRight - fromWidth, top: fromTop, right: fromRight,
    width: fromWidth, height: fromHeight,
  }
  const landing: FlightBox = {
    left: target.left, top: target.top, right: target.right,
    width: target.width, height: target.height,
  }
  const sampleAt = createSendFlight(from, landing, fromWidth)
  const duration = continuation?.ms ?? SEND_FLIGHT_MS
  const phase = continuation?.phase ?? 0
  const paint = getComputedStyle(bubble)
  const startRadius = continuation === undefined
    ? submittedRadius ?? (composer === null ? 0 : topLeftRadius(composer, origin.width, origin.height))
    : topLeftRadius(ghost, fromWidth, fromHeight)
  const endRadius = topLeftRadius(bubble, target.width, target.height)
  const label = continuation?.label ?? visualLabel(bubble)
  if (label.parentElement !== ghost) ghost.appendChild(label)
  label.style.left = '0'
  label.style.top = '0'
  label.style.width = '100%'
  label.style.height = '100%'
  // Start at the width the flight begins at, not at the bubble's: the animation
  // below takes over from here on the first frame.
  layoutText(label, fromWidth, paint)
  let active = true
  const textNode = label.querySelector<HTMLElement>('[data-smooth-funnel-text]')
  const wrapPlan = textNode === null ? undefined
    : measureWrap(textNode, paint, anchor, fromWidth, target.width, target.height)
  const changesLineCount = wrapPlan !== undefined && wrapPlan.steps.length > 0
  const compositor = singleLineBubble(paint, target.height) && !changesLineCount
  if (textNode !== null && !changesLineCount) textNode.style.width = `${rounded(target.width)}px`
  label.style.transformOrigin = compositor ? 'top left' : ''
  label.style.textAlign = paint.textAlign
  ghost.style.transformOrigin = compositor ? 'top left' : 'right center'
  ghost.style.willChange = compositor ? 'transform, opacity' : 'left, top, width, height, opacity'
  const frames = compositor
    ? compositorFrames(sampleAt, target, startRadius, endRadius, phase)
    : funnelFrames(sampleAt, anchorRect, startRadius, endRadius, phase)
  const animation = ghost.animate(frames, { duration, easing: 'linear', fill: 'both' })
  animation.pause?.()
  animation.currentTime = 0
  const paintText = (): void => {
    if (!active || textNode === null || !changesLineCount) return
    const time = Math.max(0, Math.min(1, Number(animation.currentTime ?? 0) / duration))
    const sample = sampleAt(time)
    textNode.style.width = `${rounded(wrapWidthAt(sample, time, wrapPlan))}px`
  }
  if (changesLineCount) paintText()
  const reveal = bubble.animate(revealFrames(phase, SEND_REVEAL_OFFSET),
    { duration, easing: 'linear', fill: 'both' })
  reveal.pause?.()
  reveal.currentTime = 0
  const textMotion = compositor ? label.animate(counterScaleFrames(sampleAt, target),
    { duration, easing: 'linear', fill: 'both' }) : undefined
  textMotion?.pause?.()
  if (textMotion !== undefined) textMotion.currentTime = 0
  let flightFrame: number | undefined
  let lastFrameAt: number | undefined
  let visibleTime = 0
  let finishPending = false
  let wrapFade: Animation | undefined
  let textHeight = changesLineCount ? textNode?.getBoundingClientRect().height ?? 0 : 0
  const wrapObserver = changesLineCount && textNode !== null && typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => {
      const nextHeight = textNode.getBoundingClientRect().height
      if (active && nextHeight > textHeight + 1) {
        wrapFade?.cancel()
        wrapFade = textNode.animate([{ opacity: 0.55 }, { opacity: 1 }],
          { duration: WRAP_FADE_MS, easing: 'linear' })
      }
      textHeight = nextHeight
    })
    : undefined
  if (textNode !== null) wrapObserver?.observe(textNode)
  const motion: FunnelMotion = {
    target: bubble, duration, ghost, label,
    animation, reveal,
    stop() {
      if (!active) return
      active = false
      animation.cancel()
      if (flightFrame !== undefined) cancelAnimationFrame(flightFrame)
      reveal.cancel()
      textMotion?.cancel()
      wrapObserver?.disconnect()
      wrapFade?.cancel()
      ghost.remove()
      onDone(motion)
    },
    retarget(next, progress) {
      if (!active || !next.isConnected) return undefined
      // A paused transform animation can report the ghost's untransformed
      // landing box before its first composite. Use the same sampled geometry
      // that paints the capsule, then account for scroll movement of its flow.
      // Reading its box here made an early echo-to-user handoff jump to the
      // right edge before the first visible frame.
      const sampled = sampleAt(visibleTime / duration)
      const currentAnchor = anchor.getBoundingClientRect()
      const visual = compositor ? {
        width: sampled.width,
        height: sampled.height,
        right: sampled.x + sampled.width + currentAnchor.left - anchorRect.left,
        top: sampled.y + currentAnchor.top - anchorRect.top,
      } : ghost.getBoundingClientRect()
      const seen = compositor ? visibleTime / duration
        : phaseAtWidth(sampleAt, visual.width, progress)
      const remaining = Math.max(1, duration * (1 - seen))
      const handoffPhase = phase + (1 - phase) * seen
      active = false
      animation.cancel()
      if (flightFrame !== undefined) cancelAnimationFrame(flightFrame)
      reveal.cancel()
      textMotion?.cancel()
      wrapObserver?.disconnect()
      wrapFade?.cancel()
      onDone(motion)
      const nextRow = next.closest<HTMLElement>(ROW_SELECTOR) ?? row
      const replacement = startMotion(next, nextRow, onDone, {
        ghost, label,
        width: visual.width,
        height: visual.height,
        right: visual.right, top: visual.top,
        ms: remaining, phase: handoffPhase,
      }, ensureFlowPosition)
      if (replacement === undefined) {
        ghost.remove()
      }
      return replacement
    },
  }
  const advance = (now: number): void => {
    flightFrame = undefined
    if (!active) return
    if (finishPending) {
      motion.stop()
      return
    }
    // WAAPI's wall clock keeps moving while a 40k-node Host commit blocks the
    // renderer. Scrub only by time the user could have seen, so the first
    // painted frame is the composer and a long task cannot skip the flight.
    if (lastFrameAt !== undefined) visibleTime = Math.min(duration,
      visibleTime + Math.min(20, Math.max(0, now - lastFrameAt)))
    lastFrameAt = now
    animation.currentTime = visibleTime
    reveal.currentTime = visibleTime
    if (textMotion !== undefined) textMotion.currentTime = visibleTime
    paintText()
    if (visibleTime >= duration) finishPending = true
    flightFrame = requestAnimationFrame(advance)
  }
  flightFrame = requestAnimationFrame(advance)
  return motion
}

export function installSmoothMessageSend(options: SmoothMessageSendOptions = {}): () => void {
  if (typeof document === 'undefined') return () => {}
  const enabled = options.enabled ?? (() => true)
  const preference = options.motionPreference ?? (() => 'auto')
  const motions = new Set<FunnelMotion>()
  const echoes = new WeakMap<HTMLElement, PendingEcho[]>()
  const flows = new WeakSet<HTMLElement>()
  const positionedFlows = new Map<HTMLElement, string>()
  const raisedScrolls = new Map<HTMLElement, { position: string; zIndex: string; count: number }>()
  const motionScrolls = new Map<FunnelMotion, HTMLElement>()
  let submittedAt = 0
  let submittedOrigin: DOMRect | undefined
  let submittedRadius: number | undefined
  let existingAtSubmit = false
  let composerDrop: { top: number; left: number; at: number } | undefined
  let composerDropFrame: number | undefined
  let composerDropAnimation: Animation | undefined
  const allowed = (): boolean => enabled() && !reducedMotion(preference())
  const stopComposerDrop = (): void => {
    composerDrop = undefined
    if (composerDropFrame !== undefined) cancelAnimationFrame(composerDropFrame)
    composerDropFrame = undefined
    composerDropAnimation?.cancel()
    composerDropAnimation = undefined
  }
  const sync = (): void => {
    if (allowed()) return
    for (const motion of [...motions]) motion.stop()
    stopComposerDrop()
  }
  const unsubscribe = options.subscribe?.(sync)
  const register = (motion: FunnelMotion | undefined, echo?: PendingEcho): void => {
    if (motion === undefined) return
    motions.add(motion)
    const scroll = motion.ghost.closest<HTMLElement>('[data-conversation-scroll]')
    if (scroll !== null) {
      let raised = raisedScrolls.get(scroll)
      if (raised === undefined) {
        raised = { position: scroll.style.position, zIndex: scroll.style.zIndex, count: 0 }
        raisedScrolls.set(scroll, raised)
        // The ghost is inside this scroll pane. Its own z-index cannot cross
        // the pane's stacking context to paint above the composer.
        if (getComputedStyle(scroll).position === 'static') scroll.style.position = 'relative'
        scroll.style.zIndex = '1001'
      }
      raised.count++
      motionScrolls.set(motion, scroll)
    }
    if (echo !== undefined) echo.motion = motion
  }
  const done = (motion: FunnelMotion): void => {
    motions.delete(motion)
    const scroll = motionScrolls.get(motion)
    if (scroll === undefined) return
    motionScrolls.delete(motion)
    const raised = raisedScrolls.get(scroll)
    if (raised === undefined || --raised.count > 0) return
    scroll.style.position = raised.position
    scroll.style.zIndex = raised.zIndex
    raisedScrolls.delete(scroll)
  }
  const ensureFlowPosition = (flow: HTMLElement): void => {
    const position = getComputedStyle(flow).position
    if ((position !== '' && position !== 'static') || positionedFlows.has(flow)) return
    positionedFlows.set(flow, flow.style.position)
    flow.style.position = 'relative'
  }
  // Position the Host flow when the conversation mounts, while the browser is
  // otherwise idle. Doing this during the first send invalidates a long
  // transcript's layout at the exact moment the bubble starts flying.
  for (const flow of document.querySelectorAll<HTMLElement>('[data-conversation-scroll] [data-chat-flow]')) {
    flows.add(flow)
    ensureFlowPosition(flow)
  }
  const sampleComposerDrop = (): void => {
    composerDropFrame = undefined
    const pending = composerDrop
    if (pending === undefined || !allowed()) return
    const card = document.querySelector<HTMLElement>('[data-composer-card]')
    const rect = card?.getBoundingClientRect()
    if (card !== null && card !== undefined && rect !== undefined && rect.top - pending.top > 40) {
      composerDrop = undefined
      const dx = pending.left - rect.left
      const dy = pending.top - rect.top
      const duration = Math.min(560, Math.max(380, 360 + Math.abs(dy) * 0.4))
      composerDropAnimation?.cancel()
      const animation = card.animate([
        { transform: `translate3d(${dx}px, ${dy}px, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ], { duration, easing: COMPOSER_DROP_EASING, fill: 'both' })
      composerDropAnimation = animation
      animation.addEventListener('finish', () => {
        if (composerDropAnimation !== animation) return
        animation.cancel()
        composerDropAnimation = undefined
      }, { once: true })
      return
    }
    if (performance.now() - pending.at < 1000) {
      composerDropFrame = requestAnimationFrame(sampleComposerDrop)
    } else composerDrop = undefined
  }

  const onSendGesture = (event: Event): void => {
    const target = event.target
    if (!(target instanceof Element) || target.closest('[data-composer-card], [data-composer-input]') === null) return
    if (event.type === 'keydown') {
      const key = event as KeyboardEvent
      // `isComposing` is deliberately not consulted. Most Chinese IMEs commit
      // the candidate and submit on the same Enter, so skipping composing
      // keystrokes left those sends with no recorded gesture — and therefore no
      // flight whenever the host rendered no echo row. A record that turns out
      // not to be a send is harmless: it only arms the 1s fallback window.
      if (key.key !== 'Enter' || key.shiftKey) return
    } else if (event.type === 'pointerdown') {
      const button = target.closest('button')
      if (button === null || !/发送|send/i.test(button.getAttribute('aria-label') ?? '')) return
    }
    submittedAt = Date.now()
    const card = target.closest<HTMLElement>('[data-composer-card]')
    const rect = card?.getBoundingClientRect()
    submittedOrigin = rect
    submittedRadius = card !== null && card !== undefined && rect !== undefined
      ? topLeftRadius(card, rect.width, rect.height) : undefined
    existingAtSubmit = document.querySelector('[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"]') !== null
      || (rect !== undefined && rect.top >= window.innerHeight * 0.7)
    if (!allowed() || existingAtSubmit || rect === undefined) return
    composerDrop = { top: rect.top, left: rect.left, at: performance.now() }
    if (composerDropFrame === undefined) composerDropFrame = requestAnimationFrame(sampleComposerDrop)
  }
  document.addEventListener('keydown', onSendGesture, true)
  document.addEventListener('pointerdown', onSendGesture, true)

  const observer = new MutationObserver(records => {
    const rows = new Set<HTMLElement>()
    const newFlows = new Set<HTMLElement>()
    const removedEchoes: Array<{ flow: HTMLElement; text: string }> = []
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue
        if (node.matches('[data-chat-flow]')) newFlows.add(node)
        for (const flow of node.querySelectorAll<HTMLElement>('[data-chat-flow]')) newFlows.add(flow)
        for (const row of rowsAdded(node)) rows.add(row)
      }
      const flow = record.target instanceof HTMLElement
        ? record.target.closest<HTMLElement>('[data-chat-flow]') : null
      if (flow === null) continue
      for (const node of record.removedNodes) {
        if (!(node instanceof HTMLElement)) continue
        for (const row of rowsAdded(node)) {
          if (!row.hasAttribute('data-submission-echo') && !row.hasAttribute('data-pending-steering')) continue
          removedEchoes.push({ flow, text: paintedBubble(row)?.textContent ?? '' })
        }
      }
    }

    // New flows are registered before the rows are matched: a flow element and
    // its first rows arrive in the same mutation batch, so registering after the
    // loop made `flows.has(flow)` false for the first message of a freshly
    // mounted conversation — the fallback then never armed.
    for (const flow of newFlows) {
      if (flow.closest('[data-conversation-scroll]') === null) continue
      flows.add(flow)
      ensureFlowPosition(flow)
    }

    for (const row of rows) {
      if (!row.isConnected) continue
      const flow = row.closest<HTMLElement>('[data-chat-flow]')
      if (flow === null) continue
      const pending = row.hasAttribute('data-submission-echo') || row.hasAttribute('data-pending-steering')
      const bubble = paintedBubble(row)
      const text = bubble?.textContent ?? ''
      if (pending) {
        const queue = (echoes.get(flow) ?? []).filter(item => Date.now() - item.at < ECHO_TTL_MS)
        const echo: PendingEcho = { text, at: Date.now() }
        queue.push(echo)
        echoes.set(flow, queue)
        if (bubble !== undefined && allowed()) register(startMotion(bubble, row, done,
          undefined, ensureFlowPosition,
          Date.now() - submittedAt < 1000 ? submittedOrigin : undefined,
          Date.now() - submittedAt < 1000 ? submittedRadius : undefined), echo)
        continue
      }

      const queue = echoes.get(flow) ?? []
      const index = queue.findIndex(item => item.text === text && Date.now() - item.at < ECHO_TTL_MS)
      if (index !== -1) {
        const echo = queue.splice(index, 1)[0]
        if (queue.length === 0) echoes.delete(flow)
        if (echo !== undefined && bubble !== undefined && echo.motion !== undefined && allowed()) {
          // A send can block the renderer while the Host commits its row. Wall
          // time then outruns the frames the user actually saw, so retargeting
          // from Date.now() flashes the native bubble before the capsule lands.
          const phase = Math.max(0, Math.min(1,
            Number(echo.motion.animation.currentTime ?? 0) / echo.motion.duration))
          if (phase < 1) register(echo.motion.retarget(bubble, phase))
          else echo.motion.stop()
        }
        continue
      }
      if (bubble !== undefined && flows.has(flow) && Date.now() - submittedAt < 1000 && allowed()) {
        register(startMotion(bubble, row, done, undefined, ensureFlowPosition,
          submittedOrigin, submittedRadius))
      }
    }
    for (const removed of removedEchoes) {
      const echo = echoes.get(removed.flow)?.find(item => item.text === removed.text)
      echo?.motion?.stop()
      if (echo !== undefined) delete echo.motion
    }
    // Conversation switches can unmount a durable row mid-animation too.
    for (const motion of [...motions]) if (!motion.target.isConnected) motion.stop()
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })

  return () => {
    observer.disconnect()
    unsubscribe?.()
    document.removeEventListener('keydown', onSendGesture, true)
    document.removeEventListener('pointerdown', onSendGesture, true)
    stopComposerDrop()
    for (const motion of [...motions]) motion.stop()
    for (const [scroll, raised] of raisedScrolls) {
      scroll.style.position = raised.position
      scroll.style.zIndex = raised.zIndex
    }
    raisedScrolls.clear()
    motionScrolls.clear()
    for (const [flow, position] of positionedFlows) flow.style.position = position
    positionedFlows.clear()
  }
}
