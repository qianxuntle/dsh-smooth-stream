import {
  createSendFlight, SEND_FLIGHT_MS,
  type FlightBox, type FlightSample,
} from './sendFlightGeometry.ts'
import type { BubblePerformanceReport } from '../performance.ts'
import { createSendPerformance } from './sendPerformance.ts'
import { createSendTranscript } from './sendTranscript.ts'
import { sendMessageSurface } from './sendMessageSurface.ts'
import { createComposerEntrance } from './composerEntrance.ts'

/**
 * 将编辑好的消息从输入框送出，飞入它的 bubble。
 * 胶囊以 composer 的文本区域为起点——即消息被输入的那个输入框，而非整个面板——
 * 以已发送的 bubble 为终点，因此它的可见宽度、高度和位置共用同一条动画。右边缘只
 * 跨越 composer 与 bubble 之间的几个像素，左边缘则沿演示中的弧线横穿整行。
 * 一层 viewport overlay 让它的绘制不进入 transcript 的 layout。
 */

const FRAME_SAMPLES = 64
const ECHO_TTL_MS = 5000
const HANDOFF_GRACE_MS = 160
const ROW_SELECTOR = '[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-submission-echo], [data-pending-steering]'
// 飞行文本携带多少消息内容。bubble 会完整显示全部内容，
// 因此上限若明显短于真实消息，在交接时就会暴露；
// 相比这段流程所在的发送 commit，断行开销很低，
// 所以这个上限只需兜住病态的超长粘贴。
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
  readonly retainingLanding: boolean
  readonly flow: HTMLElement
  readonly port: HTMLElement
  readonly root: HTMLElement
  readonly duration: number
  readonly layer: HTMLElement
  readonly ghost: HTMLElement
  readonly label: HTMLElement
  readonly animation: Animation
  stop(): void
  adopt(bubble: HTMLElement): void
  prepareLanding(): void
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

// A folded chat preview takes its seat immediately. Giving it a flight from
// the full composer bounds would cover the preview with a much larger card.
function isFoldedPreview(bubble: HTMLElement): boolean {
  return bubble.closest('[data-bt-scroll]') !== null
    && getComputedStyle(bubble).overflowY === 'clip'
    && bubble.scrollHeight > bubble.clientHeight + 1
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

/** 只复制那些否则会在 Host 行之外消失的 paint。 */
function visualBubble(source: HTMLElement, width: number, height: number): HTMLElement {
  // funnel 只是被绘制的表面。在此克隆富消息内容
  // 会让长提示词上的发送 commit 阻塞，动画还没开始就被拖住。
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
  // 这个绝对定位的视觉元素，在动画盒尺寸变化时
  // 不得使 transcript 的 layout 失效。
  style.contain = 'layout paint'
  style.willChange = 'transform, clip-path'
  // 动画裁剪提供可见的圆角；固定的 paint 盒不得
  // 以自身（通常更大）的尺寸再添加一个圆角。
  style.borderRadius = '0'
  style.opacity = '1'
  style.visibility = 'visible'
  style.animation = 'none'
  style.transition = 'none'
  return ghost
}

/**
 * 胶囊的文本部分。它位于被绘制的 bubble 内部，因此 Host 主题与
 * Chromium 的自动暗化会把它的文本绘制在同一背景之上。文本按 layout
 * 从胶囊的可见左边缘开始。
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
 * 让飞行中的文本按它将要落位的盒子排布。
 *
 * 胶囊在飞行结束时把文本交给原生 bubble，因此用户在飞入过程中看到的
 * 断行必须与 bubble 最终的断行一致。改为按 composer 测量——或者像这里
 * 以前那样固定 `white-space: pre` 使其完全无法折行——会让长消息以一条
 * 2000px 的单行走完整个飞行，只在已经开始淡出时才折成 bubble 的真实行，
 * 读起来就像文本直到最后一刻才突然归位。
 *
 * 这里复制 bubble 的 padding、border 和换行规则，使断行与之完全一致。
 * 文本锚定在该盒的左上角，也正是胶囊可见盒到达的位置，因此 bubble
 * 接管时无需移动。
 */
function layoutText(label: HTMLElement, width: number, paint: CSSStyleDeclaration): void {
  const text = label.querySelector<HTMLElement>('[data-smooth-funnel-text]')
  if (text === null) return
  const style = text.style
  style.width = `${width}px`
  style.boxSizing = 'border-box'
  style.padding = paint.padding === '' ? '0' : paint.padding
  // 仅为保留空间：ghost 已经绘制了 bubble 的边框，
  // 而没有样式的边框不会绘制任何内容。
  style.borderWidth = paint.borderWidth
  style.whiteSpace = paint.whiteSpace
  style.wordBreak = paint.wordBreak
  style.overflowWrap = paint.overflowWrap
}

/** 按演示中胶囊的方式对可见尺寸取整。 */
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



/** 固定 overlay 与浏览器 client rect 共用 viewport 坐标。 */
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
  radiusAt: (time: number) => number,
  bounds: { width: number; height: number },
): Keyframe[] {
  const frames: Keyframe[] = []
  for (let index = 0; index <= FRAME_SAMPLES; index++) {
    const time = index / FRAME_SAMPLES
    const sample = sampleAt(time)
    frames.push(flightFrame(sample, radiusAt(time), time, bounds))
  }
  return frames
}

/**
 * 一个不透明视觉元素、一个 Animation、一个时钟。文本只按最终的
 * bubble 宽度排布一次；它随视觉元素一起飞行，没有独立的特效。
 * 原生 bubble 保持自己的 layout，但一直隐藏到这次飞行结束。
 */
function startMotion(
  bubble: HTMLElement,
  row: HTMLElement,
  onDone: (motion: FunnelMotion, finished: boolean) => void,
  transcripts: ReturnType<typeof createSendTranscript>,
  submittedOrigin?: DOMRect,
  observeGeometry?: (start: number, updated: boolean) => void,
): FunnelMotion | undefined {
  if (typeof bubble.animate !== 'function') return undefined
  const flow = row.closest<HTMLElement>('[data-chat-flow]')
  const scroll = flow?.closest<HTMLElement>('[data-conversation-scroll]')
  const card = document.querySelector<HTMLElement>('[data-composer-card]')
  const input = document.querySelector<HTMLElement>('[data-composer-input]')
  if (flow === null || flow === undefined || scroll === null || scroll === undefined) return undefined
  let root = flow
  for (let parent = flow.parentElement?.closest<HTMLElement>('[data-chat-flow]');
    parent != null && scroll.contains(parent); parent = parent.parentElement?.closest<HTMLElement>('[data-chat-flow]')) root = parent
  const transcript = transcripts.prepare(flow)
  const inputBox = input?.getBoundingClientRect()
  const origin = submittedOrigin ?? (inputBox !== undefined && inputBox.width > 0 && inputBox.height > 0
    ? inputBox : card?.getBoundingClientRect())
  const targetRect = transcript?.landing(bubble.getBoundingClientRect()) ?? bubble.getBoundingClientRect()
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
  let currentFlow = flow
  let started = false
  let initialFrame = 0
  const duration = SEND_FLIGHT_MS
  let settledBox: FlightBox | undefined
  let settledScroll: { left: number; top: number; height: number } | undefined
  let settleTimer: ReturnType<typeof setTimeout> | undefined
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
  layoutText(label, origin.width, getComputedStyle(input ?? bubble))
  ghost.append(label)
  layer.append(ghost)
  const frames = flightFrames(sampleAt, radiusAt, bounds)
  // 在浏览器启动时间线之前，先给视觉元素赋予初始形状。
  Object.assign(ghost.style, {
    transform: frames[0]!.transform,
    clipPath: frames[0]!.clipPath,
  })
  let animation: Animation
  try {
    animation = ghost.animate(frames, { duration: SEND_FLIGHT_MS, easing: 'linear', fill: 'both' })
    animation.pause()
    animation.currentTime = 0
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
  const hideMessage = (target: HTMLElement): void => {
    hide(target)
    // visibility 在整段飞行中都保留 clock/action 行的原生高度。
    // 它不得在滚动位置未补偿时提前出现。
    for (const chrome of sendMessageSurface(target).chrome) hide(chrome)
  }
  hideMessage(bubble)
  const motion: FunnelMotion = {
    get target() { return currentBubble },
    get retainingLanding() { return transcript?.active ?? false },
    get flow() { return currentFlow },
    port: scroll, root, get duration() { return duration }, layer, ghost, label, animation,
    stop() {
      if (!active) return
      active = false
      cancelAnimationFrame(initialFrame)
      clearTimeout(settleTimer)
      initialFrame = 0
      const finished = started && Number(animation.currentTime ?? 0) >= duration
      if (finished) transcript?.finish(sendMessageSurface(currentBubble).surface)
      else transcript?.stop()
      // 在同一个 JS task 内显示并移除，没有 opacity 动画，也没有空档。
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
      if (!active) { transcript?.adopt(sendMessageSurface(next).surface); return }
      hideMessage(next)
      if (currentBubble !== next) settledBox = undefined
      currentBubble = next
      currentFlow = next.closest<HTMLElement>('[data-chat-flow]') ?? currentFlow
      motion.prepareLanding()
    },
    prepareLanding() {
      if (active && !started && initialFrame === 0) initialFrame = requestAnimationFrame(startFlight)
    },
  }
  const sameBox = (a: FlightBox | undefined, b: FlightBox): boolean => a !== undefined
    && Math.abs(a.left - b.left) <= 0.1 && Math.abs(a.top - b.top) <= 0.1
    && Math.abs(a.width - b.width) <= 0.1 && Math.abs(a.height - b.height) <= 0.1
  const startFlight = (): void => {
    initialFrame = 0
    if (!active || started) return
    if (!scroll.isConnected || !root.isConnected) { motion.stop(); return }
    if (!currentBubble.isConnected) return
    const start = performance.now()
    transcript?.refresh()
    const rect = currentBubble.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) { observeGeometry?.(start, false); motion.prepareLanding(); return }
    const destination = inViewport(rect)
    const scrollBox = { left: scroll.scrollLeft, top: scroll.scrollTop, height: scroll.scrollHeight }
    const stable = sameBox(settledBox, destination) && settledScroll !== undefined
      && Math.abs(settledScroll.left - scrollBox.left) <= 0.1
      && Math.abs(settledScroll.top - scrollBox.top) <= 0.1 && settledScroll.height === scrollBox.height
    settledBox = destination
    settledScroll = scrollBox
    // Host 输入折叠改变的是实际 layout，而不只是 scrollTop。起飞前
    // 要等它们最终 commit，并等两次投影盒一致。
    const foldingSelector = '[data-input-fold], [data-chat-motion="collapse"], [data-chat-motion="reveal"]'
    const folding = root.matches(foldingSelector) || root.querySelector(foldingSelector) !== null
    if (!stable || folding) { observeGeometry?.(start, false); motion.prepareLanding(); return }
    // 本地 echo 不是权威的 Factory 座位。即使确认跨越两个 commit，
    // 也要把同一个视觉元素保持在捕获时的输入框处，直到 Host 的
    // 消息/pending steering 替换就绪。
    if (currentBubble.closest('[data-submission-echo]') !== null) { observeGeometry?.(start, false); return }
    // 提交真正稳定后的 viewport 位置，而不是猜测的未来落点。
    // transcript 会在时钟启动前释放仅用于准备的预测，
    // 因此这条曲线之后原生显现无需再做位置修正。
    transcript?.refresh(true)
    landing = destination
    sampleAt = createSendFlight(inViewport(origin), landing, origin.width)
    const flight = sampleAt
    const radius = topLeftRadius(currentBubble, rect.width, rect.height)
    radiusAt = time => startRadius + (radius - startRadius) * flight(time).progress
    bounds.width = Math.max(origin.width, landing.width)
    bounds.height = Math.max(origin.height, landing.height)
    ghost.style.width = `${bounds.width}px`
    ghost.style.height = `${bounds.height}px`
    layoutText(label, landing.width, getComputedStyle(currentBubble))
    const effect = animation.effect as KeyframeEffect | null
    if (typeof effect?.setKeyframes !== 'function') { motion.stop(); return }
    effect.setKeyframes(flightFrames(sampleAt, radiusAt, bounds))
    observeGeometry?.(start, true)
    started = true
    clearTimeout(settleTimer)
    animation.currentTime = 0
    animation.play()
    const clock = document.timeline?.currentTime ?? null
    if (clock !== null) animation.startTime = clock
    transcript?.playAlongside(animation)
  }
  // 准备最终落位时，呈现为一个静止的、输入框大小的胶囊，
  // 绝不会是临时的右对齐目标位置或额外的一段飞出。
  document.documentElement.append(layer)
  transcript?.hold()
  settleTimer = setTimeout(() => motion.stop(), ECHO_TTL_MS)
  motion.prepareLanding()
  animation.addEventListener('finish', () => {
    if (!active || !started || Number(animation.currentTime ?? 0) < duration - 0.5) return
    // 完整曲线及其截止时间在起飞时即已固定。结束时没有
    // 几何读取、目标修正或收尾段。
    motion.stop()
  })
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
  const composerEntrance = createComposerEntrance()
  const performanceCapture = createSendPerformance(
    options.diagnosticsEnabled ?? (() => false),
    report => options.onPerformanceReport?.({ ...report, transcript: transcripts.snapshot() }),
  )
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
    performanceCapture.settled(finished)
  }
  const sync = (): void => {
    if (!allowed()) {
      for (const motion of [...motions]) motion.stop()
      transcripts.dispose()
      composerEntrance.dispose()
    }
  }
  const unsubscribe = options.subscribe?.(sync)
  const begin = (bubble: HTMLElement, row: HTMLElement, recent: boolean): FunnelMotion | undefined => {
    if (!allowed() || isFoldedPreview(bubble)) return undefined
    const start = performance.now()
    const motion = startMotion(bubble, row, done, transcripts, recent ? submittedOrigin : undefined,
      (at, updated) => {
        performanceCapture.geometry(at, updated)
      })
    performanceCapture.setup(start)
    if (motion !== undefined) {
      motions.add(motion)
      rowMotions.set(row, motion)
    }
    return motion
  }
  const adopt = (motion: FunnelMotion | undefined, bubble: HTMLElement): void => {
    if (motion === undefined) return
    if (isFoldedPreview(bubble)) {
      if (motions.has(motion)) motion.stop()
      return
    }
    if (!motions.has(motion)) {
      if (allowed()) {
        motion.adopt(bubble)
        const row = bubble.closest<HTMLElement>(ROW_SELECTOR)
        if (row !== null) rowMotions.set(row, motion)
      }
      return
    }
    clearHandoff(motion)
    if (allowed()) {
      // 在 paint 之前隐藏替换元素，但把它的 layout 读取推迟到
      // 帧边界。这样多次 Host commit 可以共用一次测量。
      motion.adopt(bubble)
      motion.prepareLanding()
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
    const gestureStart = performance.now()
    performanceCapture.begin()
    queueMicrotask(() => performanceCapture.dispatched(gestureStart))
    if (allowed()) transcripts.capture()
    const card = target.closest<HTMLElement>('[data-composer-card]')
    if (allowed()) composerEntrance.capture(card)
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
    performanceCapture.gesture(gestureStart)
  }
  document.addEventListener('keydown', onSendGesture, true)
  document.addEventListener('pointerdown', onSendGesture, true)
  const onScroll = (event: Event): void => {
    const scrollStart = performance.now()
    transcripts.scroll(event)
    for (const motion of motions) {
      if (event.target === document || (event.target instanceof Element && event.target.contains(motion.flow))) {
        motion.prepareLanding()
      }
    }
    performanceCapture.scroll(scrollStart)
  }
  document.addEventListener('scroll', onScroll, { capture: true, passive: true })
  document.addEventListener('wheel', transcripts.cancelForGesture, { capture: true, passive: true })
  document.addEventListener('touchstart', transcripts.cancelForGesture, { capture: true, passive: true })

  const observer = new MutationObserver(records => {
    const observerStart = performance.now()
    if (allowed()) composerEntrance.reconcile()
    else composerEntrance.dispose()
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
      // 已完成的行可能新增 tool/attachment 子元素。它们无法开启新的
      // 飞行，因此无需为寻找被绘制的 bubble 重新扫描其富内容。
      const previousMotion = rowMotions.get(row)
      if (seenRows.has(row) && !motions.has(previousMotion!) && !previousMotion?.retainingLanding) continue
      const flow = row.closest<HTMLElement>('[data-chat-flow]')
      const bubble = paintedBubble(row)
      if (flow === null || bubble === undefined || flow.closest('[data-conversation-scroll]') === null) continue
      if (seenRows.has(row)) {
        const motion = rowMotions.get(row)
        if (motion !== undefined) {
          if (motion.target !== bubble || !motions.has(motion)) adopt(motion, bubble)
          else motion.adopt(bubble)
        }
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
      if (!motion.port.isConnected || !motion.root.isConnected) { motion.stop(); continue }
      if (motion.target.isConnected) {
        clearHandoff(motion)
        if (existingMotions.has(motion) && [...changedFlows].some(flow =>
          flow.contains(motion.flow) || motion.flow.contains(flow))) motion.prepareLanding()
      } else if (!handoffTimers.has(motion)) {
        // echo 的移除与持久插入可能落在不同的 commit 中。
        // 短暂保留同一个视觉元素，让插入操作能够接管它。
        handoffTimers.set(motion, setTimeout(() => {
          handoffTimers.delete(motion)
          if (!motion.target.isConnected) motion.stop()
        }, HANDOFF_GRACE_MS))
      }
    }
    performanceCapture.mutation(observerStart)
  })
  observer.observe(document.documentElement, {
    childList: true, subtree: true,
    attributes: true, attributeFilter: ['data-phase', 'data-content-phase', 'data-chat-motion', 'data-input-fold'],
  })

  return () => {
    observer.disconnect()
    performanceCapture.dispose()
    transcripts.dispose()
    composerEntrance.dispose()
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
