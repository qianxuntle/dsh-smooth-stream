/**
 * Pinning for the reasoning body's own tail scroll.
 *
 * The capped reasoning box scrolls inside itself, so growth arrives a line at a
 * time and the container has to stay at the bottom. The box is only a few lines
 * tall and any visible lag reads as the newest text running under the fold, so
 * unlike the conversation follower there is nothing to animate here: every
 * commit lands the scroll position on the new maximum in the same frame.
 *
 * The decision is a pure function so the timing has a test that needs no
 * rendered component.
 */

/** A sub-pixel remainder is the settled tail, not pending growth. */
export const THINK_TAIL_SETTLE_PX = 0.5

/** What one frame of the reasoning-tail pin should do. */
export interface ThinkTailFrame {
  /** Scroll position to write, or `null` when the tail is already pinned. */
  readonly write: number | null
  /** Timestamp to hand back next frame; `0` when the frame wrote. */
  readonly lastMs: number
  /** Kept for the caller's state shape; pinning never carries velocity. */
  readonly velocity: number
  /** The container's scrollHeight this frame. */
  readonly scrollHeight: number
  /** Whether the caller must schedule another frame. */
  readonly again: boolean
}

/**
 * Decide whether the reasoning body needs to be pinned this frame.
 * @param _previous - carried state; pinning is stateless and ignores it.
 * @param view - the container's geometry for this frame.
 * @param now - the frame timestamp.
 * @returns the scroll write, state to carry forward, and whether to re-arm.
 */
export function thinkTailFrame(
  _previous: { readonly lastMs: number, readonly velocity: number, readonly scrollHeight: number },
  view: {
    readonly scrollTop: number
    readonly scrollHeight: number
    readonly clientHeight: number
    readonly reduced: boolean
  },
  now: number,
): ThinkTailFrame {
  const max = Math.max(0, view.scrollHeight - view.clientHeight)
  if (max - view.scrollTop <= THINK_TAIL_SETTLE_PX) {
    return { write: null, lastMs: now, velocity: 0, scrollHeight: view.scrollHeight, again: false }
  }
  // Write the full scrollHeight; the browser clamps it to the real maximum, so
  // the last line lands flush with the bottom of the box in the same commit.
  return { write: view.scrollHeight, lastMs: 0, velocity: 0, scrollHeight: view.scrollHeight, again: false }
}
