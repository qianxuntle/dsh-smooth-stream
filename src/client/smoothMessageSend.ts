/**
 * Render a first-send funnel or an in-flow contraction on the compositor.
 * A visual copy keeps the Host's bubble paint while position, rounded clip,
 * and opacity animate without resizing transcript rows on every frame.
 * Existing-chat visuals live inside the scroll flow and move with its rows.
 */

// Dot's wide capsule collapses during the first part of the trip, then the
// narrow bubble travels most of the remaining distance before settling.
const WIDE_HOLD_OFFSET = 0.07
const SHOULDER_OFFSET = 0.14
const NECK_OFFSET = 0.27
const HOLD_REMAINING_DISTANCE = 0.84
const SHOULDER_REMAINING_DISTANCE = 0.68
const NECK_REMAINING_DISTANCE = 0.52
const REVEAL_OFFSET = 0.86
const DIRECT_REVEAL_OFFSET = 0.82
const DIRECT_GAP_PX = 96
const COMPOSER_GAP = 24
const FUNNEL_EASING = 'cubic-bezier(0.25, 0.46, 0.45, 0.94)'
const ECHO_TTL_MS = 5000
const COMPOSER_DROP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'
const ROW_SELECTOR = '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-submission-echo], [data-pending-steering]'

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

type SendMotionMode = 'first-funnel' | 'flow-funnel' | 'flow-direct'

interface FunnelMotion {
  readonly target: HTMLElement
  readonly duration: number
  readonly ghost: HTMLElement
  readonly label: HTMLElement
  readonly fromWidth: number
  readonly neckWidth: number
  readonly targetWidth: number
  readonly animation: Animation
  readonly reveal: Animation
  readonly textAnimation: Animation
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

/** Text follows the capsule's left edge without being stretched by its scale. */
function visualLabel(source: HTMLElement, left: number, top: number, width: number, height: number): HTMLElement {
  const label = document.createElement('span')
  const paint = getComputedStyle(source)
  label.textContent = source.textContent?.slice(0, 160) ?? ''
  label.setAttribute('data-smooth-funnel-label', '')
  label.setAttribute('aria-hidden', 'true')
  label.setAttribute('inert', '')
  const style = label.style
  style.position = 'fixed'
  style.left = `${left}px`
  style.top = `${top}px`
  const padX = (Number.parseFloat(paint.paddingLeft) || 0) + (Number.parseFloat(paint.paddingRight) || 0)
  const padY = (Number.parseFloat(paint.paddingTop) || 0) + (Number.parseFloat(paint.paddingBottom) || 0)
  style.width = `${Math.max(0, width - padX)}px`
  style.height = `${Math.max(0, height - padY)}px`
  style.overflow = 'hidden'
  style.clipPath = 'inset(0 0 0 0)'
  style.color = paint.color
  style.fontFamily = paint.fontFamily
  style.fontSize = paint.fontSize
  style.fontWeight = paint.fontWeight
  style.lineHeight = paint.lineHeight
  style.letterSpacing = paint.letterSpacing
  style.whiteSpace = 'pre'
  style.pointerEvents = 'none'
  style.zIndex = '1001'
  style.willChange = 'transform, opacity, clip-path'
  return label
}

function motionFrames(
  fromWidth: number, shoulderWidth: number, neckWidth: number, targetWidth: number,
  dx: number, dy: number, phase: number, startWidth: number, cornerRadius: number,
): Keyframe[] {
  const holdOffset = (WIDE_HOLD_OFFSET - phase) / (1 - phase)
  const shoulderOffset = (SHOULDER_OFFSET - phase) / (1 - phase)
  const neckOffset = (NECK_OFFSET - phase) / (1 - phase)
  const startTransform = `translate3d(${dx}px, ${dy}px, 0)`
  const clip = (width: number): string => `inset(0 0 0 ${Math.max(0, fromWidth - width)}px round ${cornerRadius}px)`
  const frames: Keyframe[] = [{
    transform: startTransform,
    clipPath: clip(startWidth), opacity: 1, offset: 0, easing: FUNNEL_EASING,
  }]
  if (holdOffset > 0 && holdOffset < 1) frames.push({
    transform: `translate3d(${dx * HOLD_REMAINING_DISTANCE}px, ${dy * HOLD_REMAINING_DISTANCE}px, 0)`,
    clipPath: clip(fromWidth), opacity: 1, offset: holdOffset, easing: FUNNEL_EASING,
  })
  if (shoulderOffset > 0 && shoulderOffset < 1) frames.push({
    transform: `translate3d(${dx * SHOULDER_REMAINING_DISTANCE}px, ${dy * SHOULDER_REMAINING_DISTANCE}px, 0)`,
    clipPath: clip(shoulderWidth), opacity: 1, offset: shoulderOffset, easing: FUNNEL_EASING,
  })
  if (neckOffset > 0 && neckOffset < 1) frames.push({
    transform: `translate3d(${dx * NECK_REMAINING_DISTANCE}px, ${dy * NECK_REMAINING_DISTANCE}px, 0)`,
    clipPath: clip(neckWidth), opacity: 1, offset: neckOffset, easing: FUNNEL_EASING,
  })
  frames.push({ transform: 'translate3d(0, 0, 0)', clipPath: clip(targetWidth), opacity: 0, offset: 1 })
  return frames
}

function revealFrames(phase: number, revealAt = REVEAL_OFFSET): Keyframe[] {
  const revealOffset = (revealAt - phase) / (1 - phase)
  const startOpacity = phase < revealAt ? 0 : Math.min(1, (phase - revealAt) / (1 - revealAt))
  const frames: Keyframe[] = [{ opacity: startOpacity, offset: 0 }]
  if (revealOffset > 0 && revealOffset < 1) frames.push({ opacity: 0, offset: revealOffset })
  frames.push({ opacity: 1, offset: 1 })
  return frames
}

function directMotionFrames(
  fromWidth: number, targetWidth: number, dx: number, dy: number,
  phase: number, startWidth: number, cornerRadius: number, startOpacity: number,
): Keyframe[] {
  const clip = (width: number): string => `inset(0 0 0 ${Math.max(0, fromWidth - width)}px round ${cornerRadius}px)`
  const settleOffset = (DIRECT_REVEAL_OFFSET - phase) / (1 - phase)
  const frames: Keyframe[] = [{
    transform: `translate3d(${dx}px, ${dy}px, 0)`, clipPath: clip(startWidth),
    opacity: startOpacity, offset: 0, easing: FUNNEL_EASING,
  }]
  if (settleOffset > 0 && settleOffset < 1) frames.push({
    transform: 'translate3d(0, 0, 0)', clipPath: clip(targetWidth),
    opacity: 1, offset: settleOffset,
  })
  frames.push({ transform: 'translate3d(0, 0, 0)', clipPath: clip(targetWidth), opacity: 0, offset: 1 })
  return frames
}

function directTextFrames(
  startLeft: number, startTop: number, targetLeft: number, targetTop: number,
  phase: number, opacity: number, contentWidth: number,
  finalVisibleWidth: number, startClipRight: number,
): Keyframe[] {
  const settleOffset = (DIRECT_REVEAL_OFFSET - phase) / (1 - phase)
  const endTransform = `translate3d(${targetLeft - startLeft}px, ${targetTop - startTop}px, 0)`
  const endClip = `inset(0 ${Math.max(0, contentWidth - finalVisibleWidth)}px 0 0)`
  const frames: Keyframe[] = [{
    transform: 'translate3d(0, 0, 0)', clipPath: `inset(0 ${startClipRight}px 0 0)`,
    opacity, offset: 0, easing: FUNNEL_EASING,
  }]
  if (settleOffset > 0 && settleOffset < 1) frames.push({
    transform: endTransform, clipPath: endClip, opacity: 1, offset: settleOffset,
  })
  frames.push({ transform: endTransform, clipPath: endClip, opacity: 0, offset: 1 })
  return frames
}

function textFrames(
  startLeft: number, startTop: number,
  holdLeft: number, holdTop: number, shoulderLeft: number, shoulderTop: number,
  neckLeft: number, neckTop: number,
  targetLeft: number, targetTop: number, phase: number, opacity: number,
  contentWidth: number, shoulderVisibleWidth: number, neckVisibleWidth: number,
  finalVisibleWidth: number, startClipRight: number,
): Keyframe[] {
  const holdOffset = (WIDE_HOLD_OFFSET - phase) / (1 - phase)
  const shoulderOffset = (SHOULDER_OFFSET - phase) / (1 - phase)
  const neckOffset = (NECK_OFFSET - phase) / (1 - phase)
  const revealOffset = (REVEAL_OFFSET - phase) / (1 - phase)
  const frames: Keyframe[] = [{ transform: 'translate3d(0, 0, 0)', opacity,
    clipPath: `inset(0 ${startClipRight}px 0 0)`, offset: 0, easing: FUNNEL_EASING }]
  if (holdOffset > 0 && holdOffset < 1) frames.push({
    transform: `translate3d(${holdLeft - startLeft}px, ${holdTop - startTop}px, 0)`,
    opacity: 1, clipPath: 'inset(0 0px 0 0)', offset: holdOffset, easing: FUNNEL_EASING,
  })
  if (shoulderOffset > 0 && shoulderOffset < 1) frames.push({
    transform: `translate3d(${shoulderLeft - startLeft}px, ${shoulderTop - startTop}px, 0)`,
    opacity: 1, clipPath: `inset(0 ${Math.max(0, contentWidth - shoulderVisibleWidth)}px 0 0)`,
    offset: shoulderOffset, easing: FUNNEL_EASING,
  })
  if (neckOffset > 0 && neckOffset < 1) frames.push({
    transform: `translate3d(${neckLeft - startLeft}px, ${neckTop - startTop}px, 0)`,
    opacity: 1, clipPath: `inset(0 ${Math.max(0, contentWidth - neckVisibleWidth)}px 0 0)`,
    offset: neckOffset, easing: FUNNEL_EASING,
  })
  if (revealOffset > 0 && revealOffset < 1) frames.push({ opacity: 1, offset: revealOffset })
  frames.push({ transform: `translate3d(${targetLeft - startLeft}px, ${targetTop - startTop}px, 0)`,
    opacity: 0, clipPath: `inset(0 ${Math.max(0, contentWidth - finalVisibleWidth)}px 0 0)`, offset: 1 })
  return frames
}

function clippedVisualWidth(ghost: HTMLElement, layoutWidth: number): number {
  const clip = getComputedStyle(ghost).clipPath
  const left = /^inset\(\s*0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+([\d.]+)px/.exec(clip)?.[1]
  return Math.max(0, layoutWidth - (Number.parseFloat(left ?? '0') || 0))
}

/** One native bubble and one visual; existing chats anchor that visual to the flow. */
function startMotion(
  bubble: HTMLElement, row: HTMLElement,
  onDone: (motion: FunnelMotion) => void,
  continuation?: { ghost: HTMLElement; label: HTMLElement; labelLeft: number; labelTop: number; labelOpacity: number; labelClipRight: number; visualOpacity: number; width: number; right: number; top: number; ms: number; phase: number },
  mode: SendMotionMode = 'first-funnel',
  ensureFlowPosition?: (flow: HTMLElement) => void,
): FunnelMotion | undefined {
  if (typeof bubble.animate !== 'function' || bubble.textContent?.trim() === '') return undefined
  const target = bubble.getBoundingClientRect()
  const composer = document.querySelector<HTMLElement>('[data-composer-card], [data-composer-input]')
  const origin = composer?.getBoundingClientRect()
  if (target.width <= 0 || origin === undefined || origin.width <= 0) return undefined
  const flow = row.closest<HTMLElement>('[data-chat-flow]')
  const followFlow = mode !== 'first-funnel'
  const direct = mode === 'flow-direct'
  if (followFlow && flow === null) return undefined
  if (followFlow && flow !== null) ensureFlowPosition?.(flow)
  const anchor: HTMLElement = followFlow ? flow! : document.body
  const anchorRect = followFlow ? anchor.getBoundingClientRect() : undefined
  const rowWidth = row.getBoundingClientRect().width
  const fromWidth = continuation?.ghost.style.width
    ? Number.parseFloat(continuation.ghost.style.width)
    : Math.max(target.width, Math.min(origin.width * 0.52, rowWidth > 0 ? rowWidth * 0.82 : origin.width))
  if (!Number.isFinite(fromWidth) || fromWidth <= 0) return undefined
  const neckWidth = Math.max(1, Math.min(target.width - 2, Math.max(56, Math.min(72, target.width * 0.5))))
  const shoulderWidth = Math.min(fromWidth, Math.max(neckWidth * 2, Math.min(140, target.width * 1.9)))
  const ghost = continuation?.ghost ?? visualBubble(bubble, fromWidth, target.height)
  ghost.style.position = followFlow ? 'absolute' : 'fixed'
  if (ghost.parentElement !== anchor) anchor.appendChild(ghost)
  ghost.style.left = `${target.right - fromWidth - (anchorRect?.left ?? 0)}px`
  ghost.style.top = `${target.top - (anchorRect?.top ?? 0)}px`
  const dx = continuation === undefined ? (direct ? 0 : origin.right - target.right) : continuation.right - target.right
  const dy = continuation === undefined && !direct
    ? origin.top - target.top - target.height - COMPOSER_GAP
    : (continuation?.top ?? target.top) - target.top
  const duration = continuation?.ms ?? (direct ? 280 : Math.min(520, Math.max(340, 310 + Math.abs(dy) * 0.42)))
  const phase = continuation?.phase ?? 0
  const startWidth = continuation?.width ?? fromWidth
  const paint = getComputedStyle(bubble)
  const cornerRadius = Math.max(0, Math.min(target.height / 2,
    Number.parseFloat(paint.borderTopLeftRadius) || target.height / 2))
  const padLeft = Number.parseFloat(paint.paddingLeft) || 0
  const padTop = Number.parseFloat(paint.paddingTop) || 0
  const labelStartLeft = continuation?.labelLeft ?? target.right - fromWidth + dx + padLeft
  const labelStartTop = continuation?.labelTop ?? target.top + dy + padTop
  const label = continuation?.label ?? visualLabel(bubble, labelStartLeft, labelStartTop, fromWidth, target.height)
  label.style.position = followFlow ? 'absolute' : 'fixed'
  if (label.parentElement !== anchor) anchor.appendChild(label)
  label.style.left = `${labelStartLeft - (anchorRect?.left ?? 0)}px`
  label.style.top = `${labelStartTop - (anchorRect?.top ?? 0)}px`
  const holdLeft = target.right + dx * HOLD_REMAINING_DISTANCE - fromWidth + padLeft
  const holdTop = target.top + dy * HOLD_REMAINING_DISTANCE + padTop
  const shoulderLeft = target.right + dx * SHOULDER_REMAINING_DISTANCE - shoulderWidth + padLeft
  const shoulderTop = target.top + dy * SHOULDER_REMAINING_DISTANCE + padTop
  const neckLeft = target.right + dx * NECK_REMAINING_DISTANCE - neckWidth + padLeft
  const neckTop = target.top + dy * NECK_REMAINING_DISTANCE + padTop
  const endLeft = target.right - target.width + padLeft
  const endTop = target.top + padTop
  const contentWidth = Number.parseFloat(label.style.width) || 0
  const padX = padLeft + (Number.parseFloat(paint.paddingRight) || 0)
  const shoulderVisibleWidth = Math.max(0, shoulderWidth - padX)
  const neckVisibleWidth = Math.max(0, neckWidth - padX)
  const finalVisibleWidth = Math.max(0, target.width - padX)
  let active = true
  const animation = ghost.animate(direct
    ? directMotionFrames(fromWidth, target.width, dx, dy, phase, startWidth, cornerRadius,
      continuation?.visualOpacity ?? 1)
    : motionFrames(fromWidth, shoulderWidth, neckWidth, target.width,
      dx, dy, phase, startWidth, cornerRadius),
    { duration, easing: 'linear', fill: 'forwards' })
  const textAnimation = label.animate(direct
    ? directTextFrames(labelStartLeft, labelStartTop, endLeft, endTop, phase,
      continuation?.labelOpacity ?? 1, contentWidth, finalVisibleWidth,
      continuation?.labelClipRight ?? 0)
    : textFrames(labelStartLeft, labelStartTop,
      holdLeft, holdTop, shoulderLeft, shoulderTop, neckLeft, neckTop,
      endLeft, endTop, phase, continuation?.labelOpacity ?? 1,
      contentWidth, shoulderVisibleWidth, neckVisibleWidth, finalVisibleWidth,
      continuation?.labelClipRight ?? 0),
    { duration, easing: 'linear', fill: 'forwards' })
  const reveal = bubble.animate(revealFrames(phase, direct ? DIRECT_REVEAL_OFFSET : REVEAL_OFFSET),
    { duration, easing: 'linear', fill: 'forwards' })
  const motion: FunnelMotion = {
    target: bubble, duration, ghost, label, fromWidth, neckWidth, targetWidth: target.width,
    animation, reveal, textAnimation,
    stop() {
      if (!active) return
      active = false
      animation.cancel()
      reveal.cancel()
      textAnimation.cancel()
      ghost.remove()
      label.remove()
      onDone(motion)
    },
    retarget(next, progress) {
      if (!active || !next.isConnected) return undefined
      const visual = ghost.getBoundingClientRect()
      const visualWidth = clippedVisualWidth(ghost, fromWidth)
      const visualOpacity = Number.parseFloat(getComputedStyle(ghost).opacity) || 0
      const textVisual = label.getBoundingClientRect()
      const labelPaint = getComputedStyle(label)
      const labelOpacity = Number.parseFloat(labelPaint.opacity) || 0
      const labelClipRight = Number.parseFloat(/inset\(\s*[\d.]+px\s+([\d.]+)px/.exec(labelPaint.clipPath)?.[1] ?? '0')
      const remaining = Math.max(1, duration * (1 - progress))
      active = false
      animation.cancel()
      reveal.cancel()
      textAnimation.cancel()
      onDone(motion)
      const nextRow = next.closest<HTMLElement>(ROW_SELECTOR) ?? row
      const replacement = startMotion(next, nextRow, onDone, {
        ghost, label, labelLeft: textVisual.left, labelTop: textVisual.top, labelOpacity,
        labelClipRight, visualOpacity,
        width: visualWidth, right: visual.right, top: visual.top,
        ms: remaining, phase: progress,
      }, mode, ensureFlowPosition)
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
  const modeForRow = (flow: HTMLElement, row: HTMLElement, bubble: HTMLElement): SendMotionMode => {
    const existing = Date.now() - submittedAt < 1000 ? existingAtSubmit
      : [...flow.querySelectorAll<HTMLElement>(ROW_SELECTOR)].some(candidate => candidate !== row)
    if (!existing) return 'first-funnel'
    const composer = document.querySelector<HTMLElement>('[data-composer-card], [data-composer-input]')
    const gap = (composer?.getBoundingClientRect().top ?? 0) - bubble.getBoundingClientRect().bottom
    return gap > DIRECT_GAP_PX ? 'flow-funnel' : 'flow-direct'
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
      if (key.key !== 'Enter' || key.shiftKey || key.isComposing) return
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
          undefined, modeForRow(flow, row, bubble), ensureFlowPosition), echo)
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
        register(startMotion(bubble, row, done, undefined, modeForRow(flow, row, bubble), ensureFlowPosition))
      }
    }
    for (const flow of newFlows) flows.add(flow)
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
