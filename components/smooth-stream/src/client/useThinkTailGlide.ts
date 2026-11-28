/**
 * The reasoning body's own tail scroll, driven on the SHARED document clock.
 *
 * The capped reasoning box scrolls inside itself, so every wrap it grows by
 * one line and the container has to advance to stay pinned. The timing lives
 * in `thinkTailGlide.ts`; this module only wires that timing to the DOM.
 *
 * Why the shared clock and not a private rAF chain: a private chain always
 * runs AFTER the conversation follow engine, which writes the port's
 * transforms, margins and scrollTop at the end of its own frame. The glide's
 * geometry reads therefore landed on a DOM that had just been dirtied, and
 * the browser had to run layout a second time in the same frame. On the
 * shared clock the measurement happens in the coordinator's READ phase —
 * before any task writes — and the scroll write happens in its WRITE phase,
 * after them. One layout per frame instead of two, and one rAF chain for the
 * whole document instead of one per reasoning body.
 */

import { useEffect, useRef, type RefObject } from 'react'
import { FrameCoordinator } from './FrameCoordinator.ts'
import { thinkTailFrame } from './thinkTailGlide.ts'

export interface ThinkTailGlideOptions {
  /** The capped scroll box that holds the reasoning body. */
  readonly elementRef: RefObject<HTMLElement | null>
  /** Whether the body is live: only a running body owns its reading position. */
  readonly active: boolean
  /** Whether the reader asked for reduced motion. */
  readonly reduced: boolean
  /** Whether the live stream still owns this scroller. */
  readonly followActiveRef: { readonly current: boolean }
  /** Whether the reader took the scroll position away. */
  readonly userScrolledRef: { readonly current: boolean }
}

interface TailGeometry {
  readonly scrollTop: number
  readonly scrollHeight: number
  readonly clientHeight: number
}

/**
 * Keep the reasoning body pinned to its tail while it streams.
 *
 * The glide is velocity-fed, so its state has to survive across the commits
 * that land while it runs; it is carried in a ref, not in the effect.
 */
export function useThinkTailGlide(options: ThinkTailGlideOptions): void {
  const { elementRef, active, reduced, followActiveRef, userScrolledRef } = options
  const geometryRef = useRef<TailGeometry | null>(null)
  const writeRef = useRef<number | null>(null)
  // Carried across commits on purpose: the tail glide is velocity-fed, and the
  // smoothed growth rate has to survive the effect re-running for every commit.
  const glideRef = useRef({ lastMs: 0, velocity: 0, scrollHeight: 0 })

  useEffect(() => {
    if (!active) return
    const el = elementRef.current
    if (el === null) return
    const coordinator = FrameCoordinator.forDocument()
    const taskId = coordinator.registerTask({
      onRead: () => {
        // Measure only. The read phase runs before every task writes, so this
        // is the one geometry read in the frame that does not follow a write.
        geometryRef.current = {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        }
      },
      onSimulate: (now) => {
        // Re-checked at frame time: the stream may have stopped, the block may
        // have collapsed, or the user may have scrolled since scheduling. A
        // queued frame never steals the position back.
        if (!followActiveRef.current || userScrolledRef.current) return false
        // Keep the read phase running for as long as the stream owns this
        // scroller. The body grows on every reveal commit, and the glide can
        // only know whether it still has a tail to follow by MEASURING it: a
        // glide that settled and stopped asking would never see the next wrap.
        coordinator.requestRead()
        const geometry = geometryRef.current
        if (geometry === null) return true
        const frame = thinkTailFrame(glideRef.current, {
          scrollTop: geometry.scrollTop,
          scrollHeight: geometry.scrollHeight,
          clientHeight: geometry.clientHeight,
          reduced,
        }, now)
        glideRef.current = {
          lastMs: frame.lastMs,
          velocity: frame.velocity,
          scrollHeight: frame.scrollHeight,
        }
        writeRef.current = frame.write
        return frame.again
      },
      onWrite: () => {
        const write = writeRef.current
        writeRef.current = null
        if (write !== null) el.scrollTop = write
      },
    })
    return () => {
      coordinator.unregisterTask(taskId)
      writeRef.current = null
      geometryRef.current = null
    }
  }, [elementRef, active, reduced, followActiveRef, userScrolledRef])
}
