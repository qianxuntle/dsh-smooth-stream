import { SEND_FLIGHT_MS, sendFlightEase, sendRetargetProgress } from './sendFlightGeometry.ts'
import type { TranscriptMetrics } from '../performance.ts'

interface Offset { x: number; y: number }
interface RowSnapshot { element: HTMLElement; left: number; top: number }
interface Snapshot { rows: RowSnapshot[]; at: number }

export interface TranscriptShift {
  playAlongside(clock: Animation): void
  scroll(): void
  stop(): void
}

/** Move the visible existing transcript on the bubble clock, without moving new rows. */
export function createSendTranscript() {
  const snapshots = new Map<HTMLElement, Snapshot>()
  const active = new Map<HTMLElement, TranscriptShift>()
  let metrics: TranscriptMetrics = { capturedRows: 0, animatedRows: 0, shiftedRows: 0, maxShiftPx: 0, scrollCorrections: 0 }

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
          child.hasAttribute('data-chat-flow') || getComputedStyle(child).display === 'contents'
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
        rows.push({ element: child, left: rect.left, top: rect.top })
        if (rows.length >= 64) break
      }
      metrics.capturedRows += rows.length
      if (rows.length > 0) snapshots.set(port, { rows, at: Date.now() })
    }
  }

  const prepare = (flow: HTMLElement): TranscriptShift | undefined => {
    const port = flow.closest<HTMLElement>('[data-conversation-scroll]')
    if (port === null) return undefined
    const snapshot = snapshots.get(port)
    if (snapshot === undefined || Date.now() - snapshot.at > 1000) return undefined
    snapshots.delete(port)
    active.get(port)?.stop()
    const rows = snapshot.rows.filter(row => row.element.isConnected && typeof row.element.animate === 'function').map(row => {
      const finalRect = row.element.getBoundingClientRect()
      const initial = { x: row.left - finalRect.left, y: row.top - finalRect.top }
      const distance = Math.hypot(initial.x, initial.y)
      if (distance > 0.5) metrics.shiftedRows++
      metrics.maxShiftPx = Math.max(metrics.maxShiftPx, distance)
      return {
        element: row.element,
        offsetAt: (time: number): Offset => {
          const remaining = 1 - sendFlightEase(time)
          return { x: initial.x * remaining, y: initial.y * remaining }
        },
        animation: undefined as Animation | undefined,
      }
    })
    if (rows.length === 0) return undefined
    let clock: Animation | undefined
    let stopped = false
    let scrollTop = port.scrollTop, scrollLeft = port.scrollLeft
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
    const shift: TranscriptShift = {
      playAlongside(master) {
        if (stopped) return
        clock = master
        try {
          for (const row of rows) {
            const animation = row.element.animate(frames(row.offsetAt), { duration: SEND_FLIGHT_MS, easing: 'linear', fill: 'both' })
            row.animation = animation
            metrics.animatedRows++
            if (master.startTime !== null) animation.startTime = master.startTime
            else animation.currentTime = master.currentTime
            animation.addEventListener('finish', () => shift.stop(), { once: true })
            animation.addEventListener('cancel', () => shift.stop(), { once: true })
          }
        } catch { shift.stop() }
      },
      scroll() {
        if (stopped) return
        const dx = port.scrollLeft - scrollLeft, dy = port.scrollTop - scrollTop
        scrollLeft = port.scrollLeft
        scrollTop = port.scrollTop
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
          effect?.setKeyframes(frames(row.offsetAt, at))
        }
      },
      stop() {
        if (stopped) return
        stopped = true
        for (const row of rows) row.animation?.cancel()
        if (active.get(port) === shift) active.delete(port)
      },
    }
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
