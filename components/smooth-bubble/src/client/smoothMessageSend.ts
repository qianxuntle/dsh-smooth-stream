import {
  createSendFlight, retargetSendFlight, sendRetargetProgress, SEND_FLIGHT_MS,
  type FlightBox, type FlightSample,
} from './sendFlightGeometry.ts'
import type { BubblePerformanceReport } from '../performance.ts'
import { createSendPerformance } from './sendPerformance.ts'
import { createSendTranscript } from './sendTranscript.ts'

/**
 * Send the composed message out of the input box and into its bubble.
 * The capsule starts as the composer's text area — the box the message was typed
 * into, not the whole panel — and ends as the sent bubble, so its visible width,
 * height, and position share one animation. The right edge crosses only the few
 * pixels between composer and bubble, while the left edge follows the demo's arc
 * across the row. A viewport overlay keeps its paint out of transcript layout.
 */

const FRAME_SAMPLES = 64
const ECHO_TTL_MS = 5000
const HANDOFF_GRACE_MS = 160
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
  diagnosticsEnabled?: () => boolean
  onPerformanceReport?: (report: BubblePerformanceReport) => void
}

interface PendingEcho {
  text: string
  at: number
  motion?: FunnelMotion
}

interface FunnelMotion {
  readonly target: HTMLElement
  readonly flow: HTMLElement
  readonly duration: number
  readonly layer: HTMLElement
  readonly ghost: HTMLElement
  readonly label: HTMLElement
  readonly animation: Animation
  stop(): void
  adopt(bubble: HTMLElement): void
  retarget(bubble: HTMLElement, rect: DOMRectReadOnly): boolean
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
  ghost.removeAttribute('class')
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
    'background-color', 'background-image', 'background-size', 'background-position', 'color',
    'border-radius', 'border-color',
    'border-style', 'border-width', 'box-shadow', 'font-family', 'font-size',
    'font-weight', 'line-height', 'letter-spacing', 'text-align',
  ]) {
    const value = paint.getPropertyValue(property)
    if (value !== '') ghost.style.setProperty(property, value)
  }
  const style = ghost.style
  style.position = 'absolute'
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
  style.willChange = 'transform, clip-path'
  // The animated clip supplies the visible radius; the fixed paint box must
  // not add another corner at its own (usually larger) dimensions.
  style.borderRadius = '0'
  style.opacity = '1'
  style.visibility = 'visible'
  style.animation = 'none'
  style.transition = 'none'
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



/** The fixed overlay and browser client rects share viewport coordinates. */
function inViewport(rect: DOMRectReadOnly): FlightBox {
  return {
    left: rect.left, right: rect.right, top: rect.top,
    width: rect.width, height: rect.height,
  }
}

function flightFrame(sample: FlightSample, radius: number, offset: number, bounds: { width: number; height: number }): Keyframe {
  return {
    offset,
    transform: 'translate3d(' + roundedOffset(sample.x) + 'px, ' + roundedOffset(sample.y) + 'px, 0)',
    clipPath: `inset(0px ${rounded(bounds.width - sample.width)}px ${rounded(bounds.height - sample.height)}px 0px round ${rounded(Math.min(radius, sample.width / 2, sample.height / 2))}px)`,
  }
}

function flightFrames(
  sampleAt: (time: number) => FlightSample,
  startOffset: number,
  radiusAt: (time: number) => number,
  bounds: { width: number; height: number },
): Keyframe[] {
  const frames: Keyframe[] = []
  if (startOffset > 0) frames.push(flightFrame(sampleAt(startOffset), radiusAt(startOffset), 0, bounds))
  for (let index = 0; index <= FRAME_SAMPLES; index++) {
    const time = startOffset + (1 - startOffset) * index / FRAME_SAMPLES
    const sample = sampleAt(time)
    frames.push(flightFrame(sample, radiusAt(time), time, bounds))
  }
  return frames
}

/**
 * One opaque visual, one Animation, one clock. Text is laid out at the final
 * bubble width once; it travels inside the visual without a separate effect.
 * Native bubbles keep their layout but stay hidden until this flight finishes.
 */
function startMotion(
  bubble: HTMLElement,
  row: HTMLElement,
  onDone: (motion: FunnelMotion, finished: boolean) => void,
  transcripts: ReturnType<typeof createSendTranscript>,
  submittedOrigin?: DOMRect,
): FunnelMotion | undefined {
  if (typeof bubble.animate !== 'function') return undefined
  const flow = row.closest<HTMLElement>('[data-chat-flow]')
  const scroll = flow?.closest<HTMLElement>('[data-conversation-scroll]')
  const card = document.querySelector<HTMLElement>('[data-composer-card]')
  const input = document.querySelector<HTMLElement>('[data-composer-input]')
  if (flow === null || flow === undefined || scroll === null || scroll === undefined) return undefined
  const transcript = transcripts.prepare(flow)
  const inputBox = input?.getBoundingClientRect()
  const origin = submittedOrigin ?? (inputBox !== undefined && inputBox.width > 0 && inputBox.height > 0
    ? inputBox : card?.getBoundingClientRect())
  const targetRect = bubble.getBoundingClientRect()
  if (flow === null || flow === undefined || scroll === null || scroll === undefined
    || origin === undefined || origin.width <= 0 || origin.height <= 0
    || targetRect.width <= 0 || targetRect.height <= 0) {
    transcript?.stop()
    return undefined
  }
  let landing = inViewport(targetRect)
  let sampleAt = createSendFlight(inViewport(origin), landing, origin.width)
  const bounds = { width: Math.max(origin.width, landing.width), height: Math.max(origin.height, landing.height) }
  const startRadius = card === null ? topLeftRadius(bubble, origin.width, origin.height)
    : topLeftRadius(card, origin.width, origin.height)
  const endRadius = topLeftRadius(bubble, targetRect.width, targetRect.height)
  const originalFlight = sampleAt
  let radiusAt = (time: number): number => startRadius + (endRadius - startRadius) * originalFlight(time).progress
  let currentBubble = bubble
  let active = true
  const layer = document.createElement('div')
  layer.setAttribute('data-smooth-send-layer', '')
  layer.setAttribute('data-plugin', 'dsh-smooth-bubble')
  layer.setAttribute('aria-hidden', 'true')
  layer.setAttribute('inert', '')
  Object.assign(layer.style, {
    position: 'fixed', inset: '0',
    overflow: 'hidden', contain: 'strict',
    pointerEvents: 'none', zIndex: '9',
  })
  const ghost = visualBubble(bubble, bounds.width, bounds.height)
  Object.assign(ghost.style, { left: '0', top: '0' })
  const label = visualLabel(bubble)
  Object.assign(label.style, { left: '0', top: '0' })
  layoutText(label, landing.width, getComputedStyle(bubble))
  ghost.append(label)
  layer.append(ghost)
  document.documentElement.append(layer)
  const frames = flightFrames(sampleAt, 0, radiusAt, bounds)
  // Give the visual its first shape before the browser starts the timeline.
  Object.assign(ghost.style, {
    transform: frames[0]!.transform,
    clipPath: frames[0]!.clipPath,
  })
  let animation: Animation
  try {
    animation = ghost.animate(frames, { duration: SEND_FLIGHT_MS, easing: 'linear', fill: 'both' })
  } catch {
    transcript?.stop()
    layer.remove()
    return undefined
  }

  const hidden = new Map<HTMLElement, { value: string; priority: string }>()
  const hide = (target: HTMLElement): void => {
    if (hidden.has(target)) return
    hidden.set(target, {
      value: target.style.getPropertyValue('visibility'),
      priority: target.style.getPropertyPriority('visibility'),
    })
    target.style.setProperty('visibility', 'hidden', 'important')
  }
  hide(bubble)
  transcript?.playAlongside(animation)
  const motion: FunnelMotion = {
    get target() { return currentBubble },
    flow, duration: SEND_FLIGHT_MS, layer, ghost, label, animation,
    stop() {
      if (!active) return
      active = false
      const finished = Number(animation.currentTime ?? 0) >= SEND_FLIGHT_MS
      transcript?.stop()
      // Reveal and remove in one JS task, with no opacity animation or gap.
      for (const [target, previous] of hidden) {
        if (previous.value === '') target.style.removeProperty('visibility')
        else target.style.setProperty('visibility', previous.value, previous.priority)
      }
      hidden.clear()
      animation.cancel()
      layer.remove()
      onDone(motion, finished)
    },
    adopt(next) {
      if (!active) return
      hide(next)
      currentBubble = next
    },
    retarget(next, rect) {
      if (!active || !next.isConnected) return false
      const progress = Math.max(0, Math.min(1, Number(animation.currentTime ?? 0) / SEND_FLIGHT_MS))
      if (progress >= 1) { motion.stop(); return false }
      if (rect.width <= 0 || rect.height <= 0) { motion.stop(); return false }
      const destination = inViewport(rect)
      const changed = Math.abs(destination.left - landing.left) > 0.1
        || Math.abs(destination.top - landing.top) > 0.1
        || Math.abs(destination.width - landing.width) > 0.1
        || Math.abs(destination.height - landing.height) > 0.1
      hide(next)
      currentBubble = next
      if (!changed) return false
      const effect = animation.effect as KeyframeEffect | null
      if (typeof effect?.setKeyframes !== 'function') { motion.stop(); return false }
      landing = destination
      sampleAt = retargetSendFlight(sampleAt, progress, landing)
      const previousRadius = radiusAt
      const radiusDelta = topLeftRadius(next, rect.width, rect.height) - previousRadius(1)
      radiusAt = time => previousRadius(time) + radiusDelta * sendRetargetProgress(time, progress)
      layoutText(label, landing.width, getComputedStyle(next))
      // Only a new destination may enlarge the fixed paint box. Animation
      // frames change clipping, never the layout width/height of the ghost.
      if (landing.width > bounds.width) {
        bounds.width = landing.width
        ghost.style.width = `${bounds.width}px`
      }
      if (landing.height > bounds.height) {
        bounds.height = landing.height
        ghost.style.height = `${bounds.height}px`
      }
      // Change the remaining destination on the SAME animation and clock.
      // No cancel(), play(), currentTime reset, or second visual at handoff.
      effect.setKeyframes(flightFrames(sampleAt, progress, radiusAt, bounds))
      return true
    },
  }
  animation.addEventListener('finish', () => motion.stop(), { once: true })
  animation.addEventListener('cancel', () => motion.stop(), { once: true })
  return motion
}

export function installSmoothMessageSend(options: SmoothMessageSendOptions = {}): () => void {
  if (typeof document === 'undefined') return () => {}
  const enabled = options.enabled ?? (() => true)
  const preference = options.motionPreference ?? (() => 'auto')
  const allowed = (): boolean => enabled() && !reducedMotion(preference())
  const motions = new Set<FunnelMotion>()
  const echoes = new WeakMap<HTMLElement, PendingEcho[]>()
  const seenRows = new WeakSet<HTMLElement>()
  const rowMotions = new WeakMap<HTMLElement, FunnelMotion>()
  const recentMessages = new WeakMap<HTMLElement, PendingEcho>()
  const handoffTimers = new Map<FunnelMotion, ReturnType<typeof setTimeout>>()
  const transcripts = createSendTranscript()
  const pendingMeasurements = new Set<FunnelMotion>()
  let measureFrame = 0
  const performanceCapture = createSendPerformance(
    options.diagnosticsEnabled ?? (() => false),
    report => options.onPerformanceReport?.({ ...report, transcript: transcripts.snapshot() }),
  )
  const geometryTargets = new Map<Element, FunnelMotion>()
  const applyGeometry = (motion: FunnelMotion, rect: DOMRectReadOnly, start: number): void => {
    const updated = motion.retarget(motion.target, rect)
    performanceCapture.geometry(start, updated)
  }
  const geometryObserver = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(entries => {
    for (const entry of entries) {
      const motion = geometryTargets.get(entry.target)
      geometryTargets.delete(entry.target)
      geometryObserver!.unobserve(entry.target)
      if (motion === undefined || !motions.has(motion) || motion.target !== entry.target || !entry.target.isConnected) continue
      // Chromium has already computed this rect during rendering. Reading it
      // here cannot synchronously flush the whole conversation's layout.
      applyGeometry(motion, entry.boundingClientRect, performance.now())
    }
  })
  const forgetGeometry = (motion: FunnelMotion): void => {
    for (const [target, owner] of geometryTargets) {
      if (owner !== motion) continue
      geometryObserver?.unobserve(target)
      geometryTargets.delete(target)
    }
  }
  const measureLater = (motion: FunnelMotion): void => {
    pendingMeasurements.add(motion)
    if (measureFrame) return
    measureFrame = requestAnimationFrame(() => {
      measureFrame = 0
      const batch = [...pendingMeasurements]
      pendingMeasurements.clear()
      for (const item of batch) {
        if (!motions.has(item) || !item.target.isConnected) continue
        if (geometryObserver !== undefined) {
          if (geometryTargets.get(item.target) === item) continue
          forgetGeometry(item)
          geometryTargets.set(item.target, item)
          geometryObserver.observe(item.target)
        } else {
          const start = performance.now()
          applyGeometry(item, item.target.getBoundingClientRect(), start)
        }
      }
    })
  }
  let submittedAt: number | undefined
  let submittedOrigin: DOMRect | undefined
  let submittedText = ''
  let gestureHandled = false
  let gestureMotion: FunnelMotion | undefined
  let gestureText = ''
  for (const row of document.querySelectorAll<HTMLElement>(ROW_SELECTOR)) seenRows.add(row)

  const clearHandoff = (motion: FunnelMotion): void => {
    const timer = handoffTimers.get(motion)
    if (timer !== undefined) clearTimeout(timer)
    handoffTimers.delete(motion)
  }
  const done = (motion: FunnelMotion, finished: boolean): void => {
    clearHandoff(motion)
    motions.delete(motion)
    pendingMeasurements.delete(motion)
    forgetGeometry(motion)
    performanceCapture.settled(finished)
  }
  const sync = (): void => {
    if (!allowed()) for (const motion of [...motions]) motion.stop()
  }
  const unsubscribe = options.subscribe?.(sync)
  const begin = (bubble: HTMLElement, row: HTMLElement, recent: boolean): FunnelMotion | undefined => {
    if (!allowed()) return undefined
    const start = performance.now()
    const motion = startMotion(bubble, row, done, transcripts, recent ? submittedOrigin : undefined)
    performanceCapture.setup(start)
    if (motion !== undefined) {
      motions.add(motion)
      rowMotions.set(row, motion)
    }
    return motion
  }
  const adopt = (motion: FunnelMotion | undefined, bubble: HTMLElement): void => {
    if (motion === undefined || !motions.has(motion)) return
    clearHandoff(motion)
    if (allowed()) {
      // Hide the replacement before paint, but defer its layout read until the
      // frame boundary. Several Host commits can then share one measurement.
      motion.adopt(bubble)
      measureLater(motion)
      const row = bubble.closest<HTMLElement>(ROW_SELECTOR)
      if (row !== null) rowMotions.set(row, motion)
    }
    else motion.stop()
  }
  const onSendGesture = (event: Event): void => {
    const target = event.target
    if (!(target instanceof Element) || target.closest('[data-composer-card], [data-composer-input]') === null) return
    if (event.type === 'keydown') {
      const key = event as KeyboardEvent
      if (key.key !== 'Enter' || key.shiftKey || key.repeat) return
      if (key.isComposing || key.keyCode === 229) return
    } else {
      const button = target.closest('button')
      if (button === null || !/发送|send/i.test(button.getAttribute('aria-label') ?? '')) return
    }
    performanceCapture.begin()
    if (allowed()) transcripts.capture()
    const card = target.closest<HTMLElement>('[data-composer-card]')
    const input = card?.querySelector<HTMLElement>('[data-composer-input]')
      ?? target.closest<HTMLElement>('[data-composer-input]')
    const inputBox = input?.getBoundingClientRect()
    submittedOrigin = inputBox !== undefined && inputBox.width > 0 && inputBox.height > 0
      ? inputBox : card?.getBoundingClientRect()
    submittedText = (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement
      ? input.value : input?.textContent ?? '').trim()
    submittedAt = Date.now()
    gestureHandled = false
    gestureMotion = undefined
  }
  document.addEventListener('keydown', onSendGesture, true)
  document.addEventListener('pointerdown', onSendGesture, true)
  const onScroll = (event: Event): void => {
    transcripts.scroll(event)
    for (const motion of motions) {
      if (event.target === document || (event.target instanceof Element && event.target.contains(motion.flow))) {
        measureLater(motion)
      }
    }
  }
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  document.addEventListener('wheel', transcripts.cancelForGesture, { capture: true, passive: true })
  document.addEventListener('touchstart', transcripts.cancelForGesture, { capture: true, passive: true })

  const observer = new MutationObserver(records => {
    const observerStart = performance.now()
    const existingMotions = new Set(motions)
    const rows = new Set<HTMLElement>()
    const changedFlows = new Set<HTMLElement>()
    for (const record of records) {
      if (record.target instanceof Element && record.target.closest('[data-smooth-send-layer]') !== null) continue
      const flow = record.target instanceof Element ? record.target.closest<HTMLElement>('[data-chat-flow]') : null
      if (flow !== null) changedFlows.add(flow)
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement) || node.closest('[data-smooth-send-layer]') !== null) continue
        const parentRow = node.closest<HTMLElement>(ROW_SELECTOR)
        if (parentRow !== null) rows.add(parentRow)
        else for (const row of rowsAdded(node)) rows.add(row)
      }
    }
    for (const row of rows) {
      if (!row.isConnected) continue
      // Completed rows can gain tool/attachment children. They cannot start a
      // new flight, so do not rescan their rich content for a painted bubble.
      if (seenRows.has(row) && !motions.has(rowMotions.get(row)!)) continue
      const flow = row.closest<HTMLElement>('[data-chat-flow]')
      const bubble = paintedBubble(row)
      if (flow === null || bubble === undefined || flow.closest('[data-conversation-scroll]') === null) continue
      if (seenRows.has(row)) {
        const motion = rowMotions.get(row)
        if (motion !== undefined && motion.target !== bubble) adopt(motion, bubble)
        continue
      }
      seenRows.add(row)
      const text = bubble.textContent ?? ''
      const recent = submittedAt !== undefined && Date.now() - submittedAt < 1000
      const pending = row.hasAttribute('data-submission-echo') || row.hasAttribute('data-pending-steering')
      if (pending) {
        if (recent && gestureHandled && text === gestureText) {
          adopt(gestureMotion, bubble)
          continue
        }
        const queue = (echoes.get(flow) ?? []).filter(item => Date.now() - item.at < ECHO_TTL_MS)
        const replacement = queue.find(item => item.text === text && item.motion !== undefined
          && !item.motion.target.isConnected && (!recent || gestureHandled))
        if (replacement !== undefined) {
          adopt(replacement.motion, bubble)
          continue
        }
        const motion = begin(bubble, row, recent)
        queue.push({ text, at: Date.now(), ...(motion === undefined ? {} : { motion }) })
        echoes.set(flow, queue)
        if (recent) {
          gestureHandled = true
          gestureMotion = motion
          gestureText = text
        }
        continue
      }

      const queue = echoes.get(flow) ?? []
      const index = queue.findIndex(item => item.text === text && Date.now() - item.at < ECHO_TTL_MS)
      if (index !== -1) {
        const echo = queue.splice(index, 1)[0]!
        if (queue.length === 0) echoes.delete(flow)
        adopt(echo.motion, bubble)
        recentMessages.set(flow, echo)
        continue
      }
      const previous = recentMessages.get(flow)
      if ((!recent || gestureHandled) && previous?.text === text && Date.now() - previous.at < ECHO_TTL_MS) {
        adopt(previous.motion, bubble)
        continue
      }
      if (!recent || (submittedText !== '' && text.trim() !== submittedText)) continue
      if (gestureHandled) {
        if (text === gestureText) adopt(gestureMotion, bubble)
        continue
      }
      gestureHandled = true
      gestureText = text
      gestureMotion = begin(bubble, row, true)
      recentMessages.set(flow, { text, at: Date.now(), ...(gestureMotion === undefined ? {} : { motion: gestureMotion }) })
    }

    for (const motion of [...motions]) {
      if (!motion.flow.isConnected) { motion.stop(); continue }
      if (motion.target.isConnected) {
        clearHandoff(motion)
        if (existingMotions.has(motion) && changedFlows.has(motion.flow)) measureLater(motion)
      } else if (!handoffTimers.has(motion)) {
        // Echo removal and durable insertion may arrive in separate commits.
        // Keep the same visual briefly so that the insertion can adopt it.
        handoffTimers.set(motion, setTimeout(() => {
          handoffTimers.delete(motion)
          if (!motion.target.isConnected) motion.stop()
        }, HANDOFF_GRACE_MS))
      }
    }
    performanceCapture.mutation(observerStart)
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })

  return () => {
    observer.disconnect()
    geometryObserver?.disconnect()
    geometryTargets.clear()
    cancelAnimationFrame(measureFrame)
    pendingMeasurements.clear()
    performanceCapture.dispose()
    transcripts.dispose()
    unsubscribe?.()
    document.removeEventListener('keydown', onSendGesture, true)
    document.removeEventListener('pointerdown', onSendGesture, true)
    document.removeEventListener('scroll', onScroll, true)
    document.removeEventListener('wheel', transcripts.cancelForGesture, true)
    document.removeEventListener('touchstart', transcripts.cancelForGesture, true)
    for (const motion of [...motions]) motion.stop()
    for (const timer of handoffTimers.values()) clearTimeout(timer)
    handoffTimers.clear()
  }
}
