/**
 * Send the composed message out of the input box and into its bubble.
 * The capsule starts as the composer's own box and ends as the sent bubble, so
 * the whole flight is one clip-path animation: the right edge crosses only the
 * few pixels between the composer and the bubble, the left edge crosses most of
 * the row, and the bottom lifts the tall input box onto the bubble's line.
 * Position, rounded clip and opacity stay composited, so the transcript is
 * never resized per frame. Existing-chat visuals live inside the scroll flow
 * and move with it.
 */

// The flight is one smooth run along the straight chord between the composer's
// corner and the bubble's, so the horizontal contraction and the lift happen
// together at a single rate. It used to be four waypoints joined by straight
// lines, which left the last leg carrying half the distance in the last third of
// the time — the capsule pushed right, then pulled up.
//
// This curve is the one the demo settles on. Off the mark it keeps a little
// speed, peaks gently and settles: 17/54/87% of the distance covered at 18/42/68%
// of the time, against 16/32/48% for the waypoints.
const FLIGHT_EASING = 'cubic-bezier(0.35, 0.2, 0.5, 1)'
// The same curve as a function, for the places that need a position rather than a
// CSS easing: the frame stops below are placed on it.
function flightEase(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  const [x1, y1, x2, y2] = [0.35, 0.2, 0.5, 1]
  const coef = (p1: number, p2: number): [number, number, number] =>
    [1 - 3 * p2 + 3 * p1, 3 * p2 - 6 * p1, 3 * p1]
  const [ax, bx, cx] = coef(x1, x2)
  const [ay, by, cy] = coef(y1, y2)
  const fx = (s: number): number => ((ax * s + bx) * s + cx) * s
  const fy = (s: number): number => ((ay * s + by) * s + cy) * s
  let lo = 0, hi = 1, s = t
  for (let i = 0; i < 60; i++) {
    if (fx(s) < t) lo = s; else hi = s
    s = (lo + hi) / 2
  }
  return fy(s)
}
// Where the native bubble starts fading in, as a position along the flight.
const REVEAL_OFFSET = 0.86
const ECHO_TTL_MS = 5000
const COMPOSER_DROP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const ROW_SELECTOR = '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-submission-echo], [data-pending-steering]'
// How much of the message the flying text carries. The bubble shows all of it,
// so a cap that is much shorter than a real message is visible as lines
// appearing during the crossfade; line breaking is cheap next to the send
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
  readonly fromWidth: number
  readonly neckWidth: number
  readonly targetWidth: number
  readonly animation: Animation
  readonly labelAnimation: Animation
  readonly reveal: Animation
  readonly textAnimation: Animation | undefined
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
    'background-color', 'background-image', 'color', 'border-radius', 'border-color',
    'border-style', 'border-width', 'box-shadow', 'font-family', 'font-size',
    'font-weight', 'line-height', 'letter-spacing', 'padding', 'text-align',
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
  style.willChange = 'transform, opacity, clip-path'
  return ghost
}

/**
 * The text half of the capsule. The outer box shares the capsule's box and clip;
 * the inner text is offset by that clip's left inset, so it rides the visible
 * left edge from the input box to the bubble instead of being cut away while the
 * capsule contracts, and it is already in place when the native bubble fades in.
 */
function visualLabel(source: HTMLElement): HTMLElement {
  const label = document.createElement('span')
  const paint = getComputedStyle(source)
  label.setAttribute('data-smooth-funnel-label', '')
  label.setAttribute('aria-hidden', 'true')
  label.setAttribute('inert', '')
  const text = document.createElement('span')
  text.setAttribute('data-smooth-funnel-text', '')
  text.textContent = source.textContent?.slice(0, TEXT_LIMIT) ?? ''
  text.style.display = 'inline-block'
  text.style.willChange = 'transform'
  label.append(text)
  const style = label.style
  style.position = 'fixed'
  style.boxSizing = 'border-box'
  style.overflow = 'hidden'
  style.clipPath = 'inset(0 0 0 0)'
  style.color = paint.color
  style.fontFamily = paint.fontFamily
  style.fontSize = paint.fontSize
  style.fontWeight = paint.fontWeight
  style.lineHeight = paint.lineHeight
  style.letterSpacing = paint.letterSpacing
  style.whiteSpace = paint.whiteSpace
  style.pointerEvents = 'none'
  style.zIndex = '1001'
  style.willChange = 'transform, opacity, clip-path'
  return label
}

/**
 * Lay the flying text out in the box it is landing in.
 *
 * The capsule hands the text to the native bubble during the crossfade, so the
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

/**
 * One clip animation carries the whole flight. The capsule starts as the
 * composer's box and ends as the sent bubble, so the right edge crosses only
 * the few pixels between them, the left edge crosses most of the row, and the
 * bottom lifts the tall input box onto the bubble's line. Both paint and text
 * share the box, so this single clip also cuts the typed text away.
 *
 * The waypoint offsets carry the deceleration profile: the first three waypoints
 * each give up 16% of the remaining distance over a longer slice of the timeline
 * than the one before, so the segments between them stay linear and the capsule
 * keeps gliding. The last 52% is the arrival, and it is the only eased segment —
 * easing every keyframe braked the capsule to a near stop at each one instead,
 * which read as a stutter mid-flight.
 */
/**
 * One clip animation carries the whole flight. The capsule starts as the
 * composer's box and ends as the sent bubble, so the right edge crosses only the
 * few pixels between them, the left edge crosses most of the row, and the bottom
 * lifts the tall input box onto the bubble's line.
 *
 * The whole trip is one smooth run, not four waypoints joined by straight lines.
 * The waypoint version gave up a fixed share of the remaining distance over an
 * ever-longer slice of the timeline, which leaves the last leg carrying almost
 * everything: measured, it was 16/32/48% done at 18/42/68% of the time and then
 * covered the other half of the distance in the last third. That is the
 * push-right-then-pull-up motion — the capsule glides across and only then
 * climbs, with a visible corner where the two meet. Sampling the demo next to it
 * showed the same profile to a point; its curve is 17/54/87% over the same
 * offsets.
 *
 * So the path is the straight chord, which both axes already share, and the
 * character comes from the easing curve instead. One run of
 * `cubic-bezier(0.35, 0.2, 0.5, 1)` is what the demo uses: it keeps a little
 * speed off the mark, peaks gently and settles. `REVEAL_OFFSET` still marks where
 * the native bubble starts fading in, and it stays a position on that curve.
 */
function funnelFrames(
  fromWidth: number, fromHeight: number, boxHeight: number,
  targetWidth: number, targetHeight: number,
  dx: number, dy: number, phase: number, startWidth: number,
  cornerRadius: number, startOpacity: number,
): Keyframe[] {
  const clamp = (value: number): number => Math.max(0, Math.min(1, value))
  const px = (value: number): string => `${Math.round(Math.max(0, value) * 100) / 100}px`
  // inset(top right bottom left): the right edge never moves, the bottom lifts
  // the box onto the bubble's line, and the left does the contracting. The inset
  // is measured from the box, not from the height being shown, so a bubble that
  // is taller than the composer still opens up inside a box big enough to hold
  // its message instead of the text spilling out under a composer-sized capsule.
  const clip = (width: number, height: number): string =>
    `inset(0 0 ${px(boxHeight - height)} ${px(fromWidth - width)} round ${px(cornerRadius)})`
  const heightAt = (progress: number): number =>
    fromHeight + progress * (targetHeight - fromHeight)
  const widthAt = (progress: number): number =>
    startWidth + progress * (targetWidth - startWidth)
  // Where the flight stands at a given point of the timeline. A continuation
  // resumes mid-flight, so the remaining curve is scaled to what is still to come.
  const at = (u: number): number =>
    phase + flightEase(clamp(u)) * (1 - phase)
  const frames: Keyframe[] = [
    {
      transform: `translate3d(${px(dx * (1 - at(0)))}, ${px(dy * (1 - at(0)))}, 0)`,
      clipPath: clip(widthAt(at(0)), heightAt(at(0))), opacity: startOpacity, offset: 0,
      easing: FLIGHT_EASING,
    },
    // Opacity only: the capsule holds full paint until the native bubble starts
    // fading in, so the handoff is a crossfade in place rather than the text
    // blinking out and being redrawn. Keying it here also keeps the curve's shape
    // in the clip's own keyframe list — a stop the browser drops for clipPath
    // would let the clip interpolate straight across it and outrun the box.
    {
      transform: `translate3d(${px(dx * (1 - at(REVEAL_OFFSET)))}, ${px(dy * (1 - at(REVEAL_OFFSET)))}, 0)`,
      clipPath: clip(widthAt(at(REVEAL_OFFSET)), heightAt(at(REVEAL_OFFSET))),
      opacity: startOpacity, offset: REVEAL_OFFSET, easing: FLIGHT_EASING,
    },
    {
      transform: 'translate3d(0, 0, 0)',
      clipPath: clip(targetWidth, targetHeight), opacity: 0, offset: 1,
    },
  ]
  return frames
}

/**
 * The text rides the visible left edge: same offsets as the capsule, but the
 * only animated property is the offset that edge travels. It lands on the
 * bubble's own padding, so the native bubble can take over without a move.
 *
 * Only the stops that carry the clip are mapped. The crossfade stop is opacity
 * only, so a browser never builds a clip keyframe for it and the capsule's left
 * edge interpolates straight across it — mapping that stop anyway turned it into
 * `translateX(0)`, which walked the text back off the visible edge and then
 * shoved it the whole way into the bubble again inside the last 14% of the
 * flight. Dropping it leaves the two lists identical, so the text stays glued to
 * the edge it rides at every instant rather than only at the waypoints.
 */
function textSlideFrames(frames: Keyframe[]): Keyframe[] {
  return frames
    .filter((frame): frame is Keyframe & { clipPath: string } => typeof frame.clipPath === 'string')
    .map(frame => ({
      offset: frame.offset ?? 0,
      ...(frame.easing === undefined ? {} : { easing: frame.easing }),
      transform: `translate3d(${clipLeftInset(frame.clipPath)}px, 0, 0)`,
    }))
}

/**
 * The text column follows the capsule's visible width, so the message re-wraps
 * while it flies.
 *
 * Laying the text out once, at the width of the bubble it is landing in, is the
 * cheap version and it is the wrong one: a long message is one narrow column
 * from the first frame — seven lines wide where the input box had two — so the
 * reader watches a pre-baked block slide across instead of text folding into its
 * final shape. That is exactly the "rendered from a template" look.
 *
 * So the column is animated with the same stops as the capsule: at every instant
 * it is as wide as the capsule can show, which is the box minus the clip's left
 * inset. A long message therefore starts at the composer's full width, gives up
 * a line every time the capsule narrows past a break point, and arrives on the
 * bubble's own width — the last keyframe is exactly the bubble, so the handover
 * at the end still needs no re-wrap.
 */
function textWidthFrames(frames: Keyframe[], boxWidth: number): Keyframe[] {
  return frames
    .filter((frame): frame is Keyframe & { clipPath: string } => typeof frame.clipPath === 'string')
    .map(frame => ({
      offset: frame.offset ?? 0,
      ...(frame.easing === undefined ? {} : { easing: frame.easing }),
      width: `${Math.max(0, boxWidth - clipLeftInset(frame.clipPath))}px`,
    }))
}

function revealFrames(phase: number, revealAt = REVEAL_OFFSET): Keyframe[] {
  const revealOffset = (revealAt - phase) / (1 - phase)
  const startOpacity = phase < revealAt ? 0 : Math.min(1, (phase - revealAt) / (1 - revealAt))
  const frames: Keyframe[] = [{ opacity: startOpacity, offset: 0 }]
  if (revealOffset > 0 && revealOffset < 1) frames.push({ opacity: 0, offset: revealOffset })
  frames.push({ opacity: 1, offset: 1 })
  return frames
}

/** Left inset of a clip string such as `inset(0 0 8px 40px round 18px)`. */
function clipLeftInset(clipPath: string): number {
  const open = clipPath.indexOf('inset(')
  if (open === -1) return 0
  const round = clipPath.indexOf(' round', open)
  const body = clipPath.slice(open + 'inset('.length, round === -1 ? clipPath.indexOf(')', open) : round)
  const parts = body.trim().split(/\s+/)
  if (parts.length < 3) return 0
  return Number.parseFloat(parts[3] ?? '0') || 0
}

/** Visible size of a clipped capsule: its box minus the left and bottom insets. */
function clipInsets(ghost: HTMLElement): { left: number; bottom: number } {
  const clip = getComputedStyle(ghost).clipPath
  const open = clip.indexOf('inset(')
  if (open === -1) return { left: 0, bottom: 0 }
  const round = clip.indexOf(' round', open)
  const body = clip.slice(open + 'inset('.length, round === -1 ? clip.indexOf(')', open) : round)
  const parts = body.trim().split(/\s+/)
  // A box whose insets are all zero computes to `inset(0px)`.
  if (parts.length < 3) return { left: 0, bottom: 0 }
  const px = (value: string | undefined): number => Number.parseFloat(value ?? '0') || 0
  return { left: px(parts[3]), bottom: px(parts[2]) }
}

/**
 * One native bubble and one visual. The visual is the composer's box that
 * contracts onto the bubble, and it always lives inside the scrolling flow so
 * the transcript keeps it anchored while the flight is in the air.
 */
function startMotion(
  bubble: HTMLElement, row: HTMLElement,
  onDone: (motion: FunnelMotion) => void,
  continuation?: { ghost: HTMLElement; label: HTMLElement; width: number; height: number; opacity: number; right: number; top: number; ms: number; phase: number },
  ensureFlowPosition?: (flow: HTMLElement) => void,
): FunnelMotion | undefined {
  // Attachment-only messages carry no text, but they still get the flight: the
  // capsule is the bubble's paint and an empty label is a valid capsule. Bailing
  // on empty text used to leave image-only sends with no animation at all.
  if (typeof bubble.animate !== 'function') return undefined
  const target = bubble.getBoundingClientRect()
  const composer = document.querySelector<HTMLElement>('[data-composer-card], [data-composer-input]')
  const origin = composer?.getBoundingClientRect()
  if (target.width <= 0 || origin === undefined || origin.width <= 0 || origin.height <= 0) return undefined
  const flow = row.closest<HTMLElement>('[data-chat-flow]')
  if (flow === null) return undefined
  ensureFlowPosition?.(flow)
  const anchor: HTMLElement = flow
  const anchorRect = anchor.getBoundingClientRect()
  const rowWidth = row.getBoundingClientRect().width
  // The capsule starts as the composer itself: its full width, its full height,
  // its own place on screen. A transcript narrower than the composer clamps the
  // start so the flight never begins wider than the row it lands in.
  const fromWidth = continuation === undefined
    ? Math.min(origin.width, rowWidth > 0 ? rowWidth : origin.width)
    : Number.parseFloat(continuation.ghost.style.width) || origin.width
  const fromHeight = continuation === undefined
    ? origin.height
    : Number.parseFloat(continuation.ghost.style.height) || origin.height
  if (!Number.isFinite(fromWidth) || fromWidth <= 0 || !Number.isFinite(fromHeight) || fromHeight <= 0) {
    return undefined
  }
  // The neck is where the contraction bottoms out, and it must stay inside the
  // real gap between the composer and the bubble. An absolute cap (a fixed
  // 56-72px neck) is wrong for every bubble that is not short: a long reply
  // fills the row, so the composer and the bubble are nearly the same width and
  // the flight should stay wide the whole way in. Clamping to the bubble's own
  // width instead gives a short bubble the pronounced funnel it was drawn for
  // and leaves a wide bubble a smooth, almost-straight glide.
  const neckWidth = Math.max(1, Math.min(fromWidth - 2, target.width))
  // The capsule's box has to hold whichever is taller: the composer's input box
  // on the way out, the bubble's wrapped message on the way in. A multi-line
  // message is routinely taller than the composer it left, and sizing the box
  // from the composer alone left the text hanging out under a capsule that was
  // never big enough to clip it.
  const boxHeight = Math.max(fromHeight, target.height)
  // One rounded value for both boxes: the clip insets are rounded to 2dp, and
  // letting the layout boxes keep the raw rect height left them a fraction of a
  // pixel apart, which a bounds check reads as the text escaping the capsule.
  const boxHeightPx = Math.round(boxHeight * 100) / 100
  const ghost = continuation?.ghost ?? visualBubble(bubble, fromWidth, boxHeightPx)
  ghost.style.position = 'absolute'
  if (ghost.parentElement !== anchor) anchor.appendChild(ghost)
  // The layout box is the landing box: right edge on the bubble's right, top on
  // the bubble's top. The clip is what makes the visible box travel.
  const boxLeft = target.right - fromWidth - anchorRect.left
  const boxTop = target.top - anchorRect.top
  ghost.style.left = `${boxLeft}px`
  ghost.style.top = `${boxTop}px`
  ghost.style.height = `${boxHeightPx}px`
  const dx = continuation === undefined ? origin.right - target.right : continuation.right - target.right
  const dy = continuation === undefined ? origin.top - target.top : continuation.top - target.top
  const duration = continuation?.ms ?? Math.min(520, Math.max(340, 310 + Math.abs(dy) * 0.42))
  const phase = continuation?.phase ?? 0
  const startWidth = continuation?.width ?? fromWidth
  const startOpacity = continuation?.opacity ?? 1
  const paint = getComputedStyle(bubble)
  const cornerRadius = Math.max(0, Math.min(target.height / 2,
    Number.parseFloat(paint.borderTopLeftRadius) || target.height / 2))
  const label = continuation?.label ?? visualLabel(bubble)
  label.style.position = 'absolute'
  if (label.parentElement !== anchor) anchor.appendChild(label)
  label.style.left = `${boxLeft}px`
  label.style.top = `${boxTop}px`
  label.style.width = `${fromWidth}px`
  label.style.height = `${boxHeightPx}px`
  // Start at the width the flight begins at, not at the bubble's: the animation
  // below takes over from here on the first frame.
  layoutText(label, startWidth, paint)
  let active = true
  const frames = funnelFrames(fromWidth, fromHeight, boxHeight,
    target.width, target.height, dx, dy, phase, startWidth, cornerRadius, startOpacity)
  // Paint and text share one clip; the text additionally slides with the visible
  // left edge and re-columns to it, so it is never cut away while the capsule
  // contracts and the line breaks happen where the reader can see them.
  const animation = ghost.animate(frames, { duration, easing: 'linear', fill: 'forwards' })
  const labelAnimation = label.animate(frames, { duration, easing: 'linear', fill: 'forwards' })
  const textNode = label.querySelector<HTMLElement>('[data-smooth-funnel-text]')
  const widthFrames = textWidthFrames(frames, fromWidth)
  const textAnimation = textNode?.animate(
    textSlideFrames(frames).map((frame, index) => ({ ...frame, ...widthFrames[index] })),
    { duration, easing: 'linear', fill: 'forwards' })
  const reveal = bubble.animate(revealFrames(phase, REVEAL_OFFSET),
    { duration, easing: 'linear', fill: 'forwards' })
  const motion: FunnelMotion = {
    target: bubble, duration, ghost, label, fromWidth, neckWidth, targetWidth: target.width,
    animation, labelAnimation, reveal, textAnimation,
    stop() {
      if (!active) return
      active = false
      animation.cancel()
      labelAnimation.cancel()
      textAnimation?.cancel()
      reveal.cancel()
      ghost.remove()
      label.remove()
      onDone(motion)
    },
    retarget(next, progress) {
      if (!active || !next.isConnected) return undefined
      const visual = ghost.getBoundingClientRect()
      const insets = clipInsets(ghost)
      const visualOpacity = Number.parseFloat(getComputedStyle(ghost).opacity) || 0
      const remaining = Math.max(1, duration * (1 - progress))
      active = false
      animation.cancel()
      labelAnimation.cancel()
      textAnimation?.cancel()
      reveal.cancel()
      onDone(motion)
      const nextRow = next.closest<HTMLElement>(ROW_SELECTOR) ?? row
      const replacement = startMotion(next, nextRow, onDone, {
        ghost, label, opacity: visualOpacity,
        width: Math.max(0, fromWidth - insets.left),
        // The clip's bottom inset is measured from the box, which is the taller
        // of the composer and the bubble — not from the height the flight began
        // at, so this stays the height actually on screen.
        height: Math.max(0, boxHeight - insets.bottom),
        right: visual.right, top: visual.top,
        ms: remaining, phase: progress,
      }, ensureFlowPosition)
      if (replacement === undefined) {
        ghost.remove()
        label.remove()
      }
      return replacement
    },
  }
  animation.addEventListener('finish', () => { motion.stop() }, { once: true })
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
  let submittedAt = 0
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
    if (echo !== undefined) echo.motion = motion
  }
  const done = (motion: FunnelMotion): void => { motions.delete(motion) }
  for (const flow of document.querySelectorAll<HTMLElement>('[data-chat-flow]')) flows.add(flow)
  const ensureFlowPosition = (flow: HTMLElement): void => {
    const position = getComputedStyle(flow).position
    if ((position !== '' && position !== 'static') || positionedFlows.has(flow)) return
    positionedFlows.set(flow, flow.style.position)
    flow.style.position = 'relative'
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
    for (const flow of newFlows) flows.add(flow)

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
          undefined, ensureFlowPosition), echo)
        continue
      }

      const queue = echoes.get(flow) ?? []
      const index = queue.findIndex(item => item.text === text && Date.now() - item.at < ECHO_TTL_MS)
      if (index !== -1) {
        const echo = queue.splice(index, 1)[0]
        if (queue.length === 0) echoes.delete(flow)
        if (echo !== undefined && bubble !== undefined && echo.motion !== undefined && allowed()) {
          const phase = Math.min(1, (Date.now() - echo.at) / echo.motion.duration)
          if (phase < 1) register(echo.motion.retarget(bubble, phase))
          else echo.motion.stop()
        }
        continue
      }
      if (bubble !== undefined && flows.has(flow) && Date.now() - submittedAt < 1000 && allowed()) {
        register(startMotion(bubble, row, done, undefined, ensureFlowPosition))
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
    for (const [flow, position] of positionedFlows) flow.style.position = position
    positionedFlows.clear()
  }
}
