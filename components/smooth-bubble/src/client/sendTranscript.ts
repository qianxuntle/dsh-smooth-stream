import { SEND_FLIGHT_MS, sendFlightEase, sendRetargetProgress } from './sendFlightGeometry.ts'
import type { TranscriptMetrics } from '../performance.ts'

interface Offset { x: number; y: number }
interface RowSnapshot { element: HTMLElement; key: string | undefined; left: number; top: number }
interface Snapshot { rows: RowSnapshot[]; at: number; followingTail: boolean }

interface ScrollTimelineConstructor {
  new(options: { source: HTMLElement; axis: 'block' }): AnimationTimeline
}

export interface TranscriptShift {
  readonly active: boolean
  hold(): void
  refresh(settled?: boolean): void
  playAlongside(clock: Animation): void
  landing(rect: DOMRectReadOnly): DOMRectReadOnly
  scroll(): void
  finish(surface: HTMLElement): void
  adopt(surface: HTMLElement): void
  stop(): void
}

/** Move the visible existing transcript on the bubble clock, without moving new rows. */
export function createSendTranscript() {
  const snapshots = new Map<HTMLElement, Snapshot>()
  const active = new Map<HTMLElement, TranscriptShift>()
  let metrics: TranscriptMetrics = { capturedRows: 0, animatedRows: 0, shiftedRows: 0, maxShiftPx: 0, scrollCorrections: 0 }

  const keyOf = (element: HTMLElement): string | undefined => {
    const anchor = element.getAttribute('data-chat-anchor-key')
    if (anchor !== null) return `anchor:${anchor}`
    const flow = element.getAttribute('data-chat-flow-key')
    return flow === null ? undefined : `flow:${flow}`
  }

  const surfacesOf = (port: HTMLElement): HTMLElement[] => {
    const root = port.querySelector<HTMLElement>('[data-chat-transcript]') ?? port.querySelector<HTMLElement>('[data-chat-flow]')
    if (root === null) return []
    const surfaces: HTMLElement[] = []
    const visit = (container: HTMLElement): void => {
      for (const child of container.children) {
        if (!(child instanceof HTMLElement)) continue
        // Host slots and per-turn flows may be display:contents. They have no
        // paint box of their own, but contain the actual anchored messages.
        if (!child.hasAttribute('data-chat-anchor-key') && (
          child.hasAttribute('data-chat-flow') || child.getAttribute('data-slot') === 'conversation.chat.flow'
          || getComputedStyle(child).display === 'contents'
          || child.querySelector('[data-chat-anchor-key], [data-chat-flow]') !== null
        )) visit(child)
        else surfaces.push(child)
      }
    }
    visit(root)
    return surfaces
  }

  const capture = (): void => {
    snapshots.clear()
    metrics = { capturedRows: 0, animatedRows: 0, shiftedRows: 0, maxShiftPx: 0, scrollCorrections: 0 }
    for (const port of document.querySelectorAll<HTMLElement>('[data-conversation-scroll]')) {
      const viewport = port.getBoundingClientRect()
      const rows: RowSnapshot[] = []
      for (const child of surfacesOf(port)) {
        const rect = child.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue
        rows.push({ element: child, key: keyOf(child), left: rect.left, top: rect.top })
        if (rows.length >= 64) break
      }
      metrics.capturedRows += rows.length
      if (rows.length > 0) snapshots.set(port, { rows, at: Date.now(),
        followingTail: port.scrollHeight - port.clientHeight - port.scrollTop <= 64 })
    }
  }

  const prepare = (flow: HTMLElement): TranscriptShift | undefined => {
    const port = flow.closest<HTMLElement>('[data-conversation-scroll]')
    if (port === null) return undefined
    const snapshot = snapshots.get(port)
    if (snapshot === undefined || Date.now() - snapshot.at > 1000) return undefined
    snapshots.delete(port)
    active.get(port)?.stop()
    const scrollRange = Math.max(0, port.scrollHeight - port.clientHeight)
    let scrollTop = port.scrollTop, scrollLeft = port.scrollLeft
    const correctionRange = scrollRange + port.clientHeight * 4 + 10000
    // Native smooth scrolling and scroll events can arrive after the bubble
    // has already moved on the compositor. Counter native scrolling on a
    // ScrollTimeline, so old rows follow the bubble clock even while JS waits.
    const Timeline = (window as Window & { ScrollTimeline?: ScrollTimelineConstructor }).ScrollTimeline
    let timeline: AnimationTimeline | undefined
    if (snapshot.followingTail && scrollRange > 0 && Timeline !== undefined
      && typeof CSS !== 'undefined' && CSS.supports('animation-range', '0px 100px')) {
      try { timeline = new Timeline({ source: port, axis: 'block' }) } catch {}
    }
    let landingTop = timeline === undefined ? scrollTop : scrollRange
    let replacements: Map<string, HTMLElement> | undefined
    const rows = snapshot.rows.flatMap(row => {
      let element: HTMLElement | undefined = row.element
      if (!element.isConnected || !port.contains(element)) {
        replacements ??= new Map(surfacesOf(port).flatMap(surface => {
          const key = keyOf(surface)
          return key === undefined ? [] : [[key, surface] as const]
        }))
        element = row.key === undefined ? undefined : replacements.get(row.key)
      }
      if (element === undefined || typeof element.animate !== 'function') return []
      const finalRect = element.getBoundingClientRect()
      const initial = { x: row.left - finalRect.left, y: row.top - finalRect.top + landingTop - scrollTop }
      return [{
        element,
        key: row.key,
        sourceLeft: row.left, sourceTop: row.top,
        initial,
        willChange: element.style.willChange,
        offsetAt: (time: number): Offset => {
          const remaining = 1 - sendFlightEase(time)
          return { x: initial.x * remaining, y: initial.y * remaining }
        },
        keyframes: undefined as Keyframe[] | undefined,
        animation: undefined as Animation | undefined,
        correction: undefined as Animation | undefined,
      }]
    })
    if (rows.length === 0) return undefined
    // Existing tool groups, their headers and assistant text form ONE moving
    // transcript. Per-row FLIP deltas make a native fold/row replacement turn
    // into independent trajectories that pull an "edited" item away from text.
    // Anchor the visible group to its last durable message and share its offset.
    const anchor = [...rows].reverse().find(row => row.element.hasAttribute('data-chat-flow-kind')) ?? rows[0]!
    const groupOffset = { ...anchor.initial }
    const distance = Math.hypot(groupOffset.x, groupOffset.y)
    for (const row of rows) {
      Object.assign(row.initial, groupOffset)
      if (distance > 0.5) metrics.shiftedRows++
    }
    metrics.maxShiftPx = Math.max(metrics.maxShiftPx, distance)
    // Compensate only the native scroll still missing from this send. Once
    // it reaches the landing, subsequent reply/fold scrolling belongs to the
    // Host and must not push the message back down to the old tail position.
    const remainingScroll = (): number => Math.min(0, port.scrollTop - landingTop)
    const reachedLanding = (): boolean => remainingScroll() >= -0.5
    const correctionFrames = (): Keyframe[] => [
      { offset: 0, translate: `0px ${-landingTop}px` },
      { offset: landingTop / correctionRange, translate: '0px 0px' },
      { offset: 1, translate: '0px 0px' },
    ]
    if (timeline !== undefined) {
      try {
        const timing: KeyframeAnimationOptions & { rangeStart: string; rangeEnd: string } = {
          timeline, duration: 'auto', fill: 'both', composite: 'add',
          // Absolute offsets keep the counter-shift equal to scrollTop even
          // when new content or a native fold changes the total scroll range.
          rangeStart: '0px', rangeEnd: `${correctionRange}px`,
        }
        for (const row of rows) row.correction = row.element.animate(correctionFrames(), timing)
        metrics.scrollTimelineRows = rows.length
        metrics.anticipatedScrollPx = Math.max(0, landingTop - scrollTop)
      } catch {
        for (const row of rows) {
          row.correction?.cancel()
          row.correction = undefined
          row.initial.y -= landingTop - scrollTop
        }
        timeline = undefined
        landingTop = scrollTop
      }
    }
    let clock: Animation | undefined
    let stopped = false
    let finished = false
    let releaseTimer: ReturnType<typeof setTimeout> | undefined
    let replacementsObserver: MutationObserver | undefined
    const handoff = new Map<HTMLElement, Animation>()
    let releasing = false
    const releaseMs = 160
    let releaseStart = 0
    let releaseOffset = 0
    let releaseClock: CSSNumberish | null = null
    const scrollCorrection = (element: HTMLElement): Animation => element.animate(correctionFrames(), {
      timeline, duration: 'auto', fill: 'both', composite: 'add',
      rangeStart: '0px', rangeEnd: `${correctionRange}px`,
    } as KeyframeAnimationOptions)
    const releaseCorrection = (element: HTMLElement): Animation => {
      const animation = element.animate([
        { translate: `0px ${releaseOffset}px` },
        { translate: '0px 0px' },
      ], { duration: releaseMs, easing: 'ease-out', fill: 'both', composite: 'add' })
      if (releaseClock !== null) animation.startTime = releaseClock
      else animation.currentTime = Math.min(releaseMs, performance.now() - releaseStart)
      return animation
    }
    const release = (): void => {
      if (stopped || releasing) return
      if (reachedLanding()) { shift.stop(); return }
      // The Host may settle somewhere other than the predicted tail. Replace
      // the held offset with a bounded return to native layout, never a snap.
      releasing = true
      releaseStart = performance.now()
      releaseOffset = remainingScroll()
      releaseClock = document.timeline?.currentTime ?? null
      for (const row of rows) {
        const previous = row.correction
        row.correction = releaseCorrection(row.element)
        previous?.cancel()
      }
      for (const [element, previous] of handoff) {
        handoff.set(element, releaseCorrection(element))
        previous.cancel()
      }
      releaseTimer = setTimeout(() => shift.stop(), releaseMs)
    }
    const progress = (): number => Math.max(0, Math.min(1, Number(clock?.currentTime ?? 0) / SEND_FLIGHT_MS))
    const frames = (offsetAt: (time: number) => Offset, from = 0): Keyframe[] => {
      const values: Keyframe[] = []
      const sample = (time: number, offset: number): Keyframe => {
        const value = offsetAt(time)
        // Additive individual translate leaves the output follower's transform intact.
        return { offset, translate: `${value.x}px ${value.y}px`, composite: 'add' }
      }
      if (from > 0) values.push(sample(from, 0))
      for (let index = 0; index <= 64; index++) {
        const time = from + (1 - from) * index / 64
        values.push(sample(time, time))
      }
      return values
    }
    type AnimatedRow = (typeof rows)[number]
    const animateRow = (row: AnimatedRow): void => {
      if (row.animation !== undefined) return
      row.element.style.willChange = row.willChange === '' || row.willChange === 'auto'
        ? 'translate' : `${row.willChange}, translate`
      row.keyframes ??= frames(row.offsetAt)
      const animation = row.element.animate(row.keyframes, { duration: SEND_FLIGHT_MS, easing: 'linear', fill: 'both' })
      row.animation = animation
      if (clock === undefined) {
        animation.pause()
        animation.currentTime = 0
      } else {
        const start = clock.startTime ?? document.timeline?.currentTime ?? null
        if (start !== null) animation.startTime = start
        else animation.currentTime = clock.currentTime
      }
      animation.addEventListener('cancel', () => {
        if (row.animation === animation) shift.stop()
      }, { once: true })
    }
    const detachRow = (row: AnimatedRow): void => {
      const animation = row.animation
      row.animation = undefined
      animation?.cancel()
      row.correction?.cancel()
      row.correction = undefined
      row.element.style.willChange = row.willChange
    }
    const reconcileRows = (records: MutationRecord[]): void => {
      if (stopped || rows.every(row => row.element.isConnected && port.contains(row.element))) return
      const missing = new Set(rows.filter(row => !row.element.isConnected || !port.contains(row.element))
        .map(row => row.key).filter((key): key is string => key !== undefined))
      if (!records.some(record => [...record.addedNodes].some(node => {
        if (!(node instanceof HTMLElement)) return false
        const ownKey = keyOf(node)
        return (ownKey !== undefined && missing.has(ownKey))
          || [...node.querySelectorAll<HTMLElement>('[data-chat-anchor-key], [data-chat-flow-key]')]
            .some(child => { const key = keyOf(child); return key !== undefined && missing.has(key) })
      }))) return
      // Rebuild only when a captured OUTER surface was removed. Streaming text
      // and nested tool updates already ride that parent and do not rescan rows.
      const current = new Map(surfacesOf(port).flatMap(element => {
        const key = keyOf(element)
        return key === undefined ? [] : [[key, element] as const]
      }))
      for (const row of rows) {
        if (row.element.isConnected && port.contains(row.element)) continue
        const replacement = row.key === undefined ? undefined : current.get(row.key)
        if (replacement === undefined || replacement === row.element) continue
        detachRow(row)
        row.element = replacement
        row.willChange = replacement.style.willChange
        try {
          if (timeline !== undefined) row.correction = releasing ? releaseCorrection(replacement) : scrollCorrection(replacement)
          animateRow(row)
        } catch { shift.stop(); return }
      }
    }
    const shift: TranscriptShift = {
      get active() { return !stopped },
      hold() {
        if (stopped || clock !== undefined) return
        try { for (const row of rows) animateRow(row) } catch { shift.stop() }
      },
      refresh(settled = false) {
        if (stopped || clock !== undefined) return
        // Keep the existing group at its captured position while the Host
        // finishes folding and mounting the authoritative message. Remove our
        // own held/scroll offsets from this measurement, then update ONE delta.
        const reference = anchor.element.isConnected ? anchor : rows.find(row => row.element.isConnected)
        if (reference === undefined) return
        const rect = reference.element.getBoundingClientRect()
        const held = reference.animation === undefined ? { x: 0, y: 0 } : reference.offsetAt(0)
        const scrollOffset = timeline === undefined ? 0 : remainingScroll()
        const nativeLeft = rect.left - held.x
        const nativeTop = rect.top - held.y - scrollOffset
        const nextTop = settled || timeline === undefined ? port.scrollTop : Math.max(0, port.scrollHeight - port.clientHeight)
        const offset = { x: reference.sourceLeft - nativeLeft,
          y: reference.sourceTop - nativeTop + nextTop - port.scrollTop }
        const rangeChanged = nextTop !== landingTop
        landingTop = nextTop
        scrollTop = port.scrollTop
        scrollLeft = port.scrollLeft
        for (const row of rows) {
          if (rangeChanged) (row.correction?.effect as KeyframeEffect | null)?.setKeyframes(correctionFrames())
          if (Math.abs(row.initial.x - offset.x) <= 0.1 && Math.abs(row.initial.y - offset.y) <= 0.1) continue
          Object.assign(row.initial, offset)
          row.offsetAt = time => {
            const remaining = 1 - sendFlightEase(time)
            return { x: row.initial.x * remaining, y: row.initial.y * remaining }
          }
          row.keyframes = frames(row.offsetAt)
          ;(row.animation?.effect as KeyframeEffect | null)?.setKeyframes(row.keyframes)
        }
        metrics.anticipatedScrollPx = Math.max(0, landingTop - scrollTop)
        metrics.maxShiftPx = Math.max(metrics.maxShiftPx, Math.hypot(offset.x, offset.y))
      },
      playAlongside(master) {
        if (stopped) return
        clock = master
        try {
          const start = master.startTime ?? document.timeline.currentTime
          if (start !== null) master.startTime = start
          for (const row of rows) {
            animateRow(row)
            const animation = row.animation!
            animation.currentTime = master.currentTime
            animation.play()
            if (start !== null) animation.startTime = start
            metrics.animatedRows++
          }
        } catch { shift.stop() }
      },
      landing(rect) {
        if (stopped || timeline === undefined) return rect
        // A new row has no compensation effect of its own. Give the flying
        // bubble the same eventual tail coordinate as the existing messages.
        return new DOMRect(rect.left, rect.top + remainingScroll(), rect.width, rect.height)
      },
      scroll() {
        if (stopped) return
        if (clock === undefined) { shift.refresh(); return }
        const dx = port.scrollLeft - scrollLeft
        // The ScrollTimeline already cancels scrolling below the predicted
        // landing. Only absorb the remaining delta beyond that landing here;
        // dropping ALL deltas at the clamp let old messages jump mid-flight.
        const dy = timeline === undefined ? port.scrollTop - scrollTop
          : Math.max(0, port.scrollTop - landingTop) - Math.max(0, scrollTop - landingTop)
        scrollLeft = port.scrollLeft
        scrollTop = port.scrollTop
        if (finished) {
          if (!releasing && reachedLanding()) shift.stop()
          return
        }
        const at = progress()
        if ((dx === 0 && dy === 0) || at >= 1) return
        metrics.scrollCorrections++
        metrics.maxShiftPx = Math.max(metrics.maxShiftPx, Math.hypot(dx, dy))
        for (const row of rows) {
          const previous = row.offsetAt
          row.offsetAt = time => {
            const value = previous(time)
            const remaining = 1 - sendRetargetProgress(time, at)
            return { x: value.x + dx * remaining, y: value.y + dy * remaining }
          }
          const effect = row.animation?.effect as KeyframeEffect | null
          row.keyframes = frames(row.offsetAt, at)
          effect?.setKeyframes(row.keyframes)
        }
      },
      adopt(surface) {
        if (stopped || !finished || timeline === undefined || handoff.has(surface)) return
        // The revealed native bubble must occupy the overlay's compensated
        // landing, including when an echo is replaced after the flight ends.
        try {
          const correction = releasing ? releaseCorrection(surface) : scrollCorrection(surface)
          handoff.set(surface, correction)
          for (const [element, previous] of handoff) {
            if (element === surface) continue
            previous.cancel()
            handoff.delete(element)
          }
        } catch { shift.stop() }
      },
      finish(surface) {
        if (stopped) return
        finished = true
        shift.adopt(surface)
        // Keep the visual landing while a delayed native scroll catches up.
        // Writing scrollTop ourselves would be mistaken for reader navigation
        // by the Host and could disable its ongoing reply follow policy.
        if (timeline === undefined || reachedLanding()) shift.stop()
        else releaseTimer ??= setTimeout(release, 1000)
      },
      stop() {
        if (stopped) return
        stopped = true
        clearTimeout(releaseTimer)
        replacementsObserver?.disconnect()
        for (const correction of handoff.values()) correction.cancel()
        handoff.clear()
        for (const row of rows) {
          row.animation?.cancel()
          row.correction?.cancel()
          row.element.style.willChange = row.willChange
        }
        if (active.get(port) === shift) active.delete(port)
      },
    }
    replacementsObserver = new MutationObserver(reconcileRows)
    replacementsObserver.observe(port, { childList: true, subtree: true })
    active.set(port, shift)
    return shift
  }

  const scroll = (event: Event): void => {
    for (const [port, shift] of active) {
      if (event.target === document || (event.target instanceof Element && event.target.contains(port))) shift.scroll()
    }
  }
  const cancelForGesture = (event: Event): void => {
    if (!(event.target instanceof Element)) return
    const port = event.target.closest('[data-conversation-scroll]')
    if (port === null) return
    for (const [owner, shift] of active) if (port.contains(owner)) shift.stop()
    for (const owner of snapshots.keys()) if (port.contains(owner)) snapshots.delete(owner)
  }
  return {
    capture, prepare, scroll, cancelForGesture,
    snapshot: (): TranscriptMetrics => ({ ...metrics }),
    dispose(): void {
      snapshots.clear()
      for (const shift of [...active.values()]) shift.stop()
    },
  }
}
