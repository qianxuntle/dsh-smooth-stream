/**
 * Timing for the reasoning body's own tail scroll.
 *
 * The capped reasoning box scrolls inside itself, so every wrap it grows by one
 * line and the container has to advance to stay pinned.
 *
 * Two naive answers both look wrong. Writing the new maximum in one frame moves
 * a whole line at once — a hard cut. Chasing the new maximum on a fixed time
 * constant and then idling until the next wrap moves in bursts: the tail glides,
 * stops, glides again, and its speed has nothing to do with the speed the text is
 * actually arriving at. That reads as stutter, not as streaming.
 *
 * So the tail is driven by a **velocity feed-forward**: the smoothed growth rate
 * of the content (px/ms) is integrated into the scroll position, which keeps the
 * motion continuous and matched to the reveal whatever the reveal rate is, and a
 * short-time-constant proportional term cleans up the residual left by each
 * discrete wrap. Steady state has neither lag nor bursts.
 *
 * Kept as a pure module so the timing has a test that does not need a rendered
 * component: the disclosure that consumes it imports the Host face.
 */

/** Smoothing of the measured growth rate; long enough to average out wraps. */
export const THINK_TAIL_VELOCITY_TAU_MS = 250

/**
 * How fast the left-over distance after a wrap is cleaned up.
 *
 * Deliberately slow: a fast proportional term chases each 1-line quantum at a
 * visible per-frame step, which is the burst this module exists to avoid. The
 * feed-forward carries the motion; this only stops error from accumulating.
 * Bursts larger than {@link THINK_TAIL_MAX_GLIDE_PX} snap instead of being
 * chased by this term, so fast providers do not accumulate a visible lag.
 */
export const THINK_TAIL_CORRECTION_TAU_MS = 300

/**
 * Largest gap a glide may animate instead of snapping.
 *
 * A steady reveal wraps about one line at a time, and the feed-forward glides
 * that continuously. A burst can add many lines in one commit; animating all
 * of them lets the newest text sit several screens below the box while the
 * scroll catches up. Anything beyond roughly a line and a half is a mount-like
 * jump, not motion to animate, so it lands immediately.
 */
export const THINK_TAIL_MAX_GLIDE_PX = 32

/** A stalled or resumed frame must not integrate seconds of growth at once. */
export const THINK_TAIL_MAX_STEP_MS = 250

/** Ceiling for the feed-forward velocity, in px/ms (8000px/s). */
export const THINK_TAIL_MAX_VELOCITY = 8

/**
 * Elapsed time assumed for a glide's first frame.
 *
 * The loop starts from a commit, not from an earlier frame, so its first frame
 * has no previous timestamp. Treating that as "no time elapsed" would make the
 * whole glide return 0 and exit before it ever moves — the tail would simply
 * never follow. One nominal 60Hz frame starts it immediately instead.
 */
export const THINK_TAIL_FIRST_STEP_MS = 1000 / 60

/** A sub-pixel remainder is the settled tail, not pending motion. */
export const THINK_TAIL_SETTLE_PX = 0.5

/** What one frame of the reasoning-tail glide should do. */
export interface ThinkTailFrame {
  /** Scroll position to write, or `null` to leave the container alone. */
  readonly write: number | null
  /** Timestamp to hand back next frame; `0` when the glide ends here. */
  readonly lastMs: number
  /** Smoothed growth rate to hand back next frame, in px/ms. */
  readonly velocity: number
  /** The container's scrollHeight this frame, for the next growth probe. */
  readonly scrollHeight: number
  /** Whether the caller must schedule another frame. */
  readonly again: boolean
}

/**
 * Whether a pending distance is a wrap to absorb, not a mount to land.
 * @param remaining - px between the current scroll position and the tail.
 * @param viewport - the container's own visible height.
 */
export function thinkTailGlides(remaining: number, viewport: number): boolean {
  if (!Number.isFinite(remaining) || remaining <= THINK_TAIL_SETTLE_PX) return false
  if (!Number.isFinite(viewport) || viewport <= 0) return false
  return remaining <= THINK_TAIL_MAX_GLIDE_PX
}

/**
 * Decide one frame of the tail glide.
 *
 * The whole decision lives here rather than in the component's effect so it can
 * be tested: a glide that treats its first frame as "no time elapsed" returns a
 * zero step, the caller stops scheduling, and the reasoning body never follows
 * at all.
 * @param previous - growth rate, last stamp and last height carried forward.
 * @param view - the container's geometry for this frame.
 * @param now - the frame timestamp.
 * @returns the scroll write, the state to carry forward, and whether to re-arm.
 */
export function thinkTailFrame(
  previous: { readonly lastMs: number, readonly velocity: number, readonly scrollHeight: number },
  view: {
    readonly scrollTop: number
    readonly scrollHeight: number
    readonly clientHeight: number
    readonly reduced: boolean
  },
  now: number,
): ThinkTailFrame {
  const max = Math.max(0, view.scrollHeight - view.clientHeight)
  const remaining = max - view.scrollTop
  const dtMs = previous.lastMs === 0
    ? THINK_TAIL_FIRST_STEP_MS
    : Math.min(THINK_TAIL_MAX_STEP_MS, Math.max(0.001, now - previous.lastMs))
  // The step the content took since the last frame, as a rate. A wrap is one
  // line arriving at once, so this is spiky by nature; smoothing it is what
  // turns those spikes into the average pace the reader is actually seeing.
  //
  // This runs on EVERY frame, including frames where nothing grew: freezing the
  // estimate while the tail is pinned would let each wrap add to it without ever
  // decaying, and the tail would slowly speed up to twice the real pace.
  const growth = Math.max(0, view.scrollHeight - previous.scrollHeight)
  const instant = Math.min(THINK_TAIL_MAX_VELOCITY, growth / dtMs)
  const velocity = previous.velocity
    + (instant - previous.velocity) * (1 - Math.exp(-dtMs / THINK_TAIL_VELOCITY_TAU_MS))

  // Reduced motion lands immediately and forgets the pace.
  if (view.reduced) {
    return {
      write: remaining > THINK_TAIL_SETTLE_PX ? view.scrollHeight : null,
      lastMs: 0,
      velocity: 0,
      scrollHeight: view.scrollHeight,
      again: false,
    }
  }
  // Already pinned: stop, carrying the (decayed) estimate forward so a pause
  // does not restart the pace from nothing.
  if (remaining <= THINK_TAIL_SETTLE_PX) {
    return { write: null, lastMs: now, velocity, scrollHeight: view.scrollHeight, again: false }
  }
  // A mount or a restore is not a wrap: land it instead of animating a scroll
  // the reader did not ask for.
  if (!thinkTailGlides(remaining, view.clientHeight)) {
    return {
      write: view.scrollHeight,
      lastMs: 0,
      velocity: 0,
      scrollHeight: view.scrollHeight,
      again: false,
    }
  }

  // Feed-forward: move at the pace the text is arriving, so the tail never
  // alternates between gliding and idling.
  let next = view.scrollTop + velocity * dtMs
  // The residual after the feed-forward is the wrap quantum the smoothing has
  // not booked yet; a short proportional term removes it without a visible kick.
  const residual = max - next
  if (residual > 0) next += residual * (1 - Math.exp(-dtMs / THINK_TAIL_CORRECTION_TAU_MS))
  next = Math.min(max, Math.max(0, next))

  return {
    write: next,
    lastMs: now,
    velocity,
    scrollHeight: view.scrollHeight,
    again: max - next > THINK_TAIL_SETTLE_PX,
  }
}


