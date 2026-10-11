/**
 * Frozen-prefix / live-tail split for a long streamed text body.
 *
 * The reveal cadence commits once per animation frame, and each commit hands a
 * fresh string to React. Rendering that string as ONE text node makes every
 * commit cost proportional to everything revealed SO FAR: React re-diffs the
 * whole subtree and the browser re-rasterises the whole node, while the box only
 * shows its last screenful. At `max` reasoning effort a thinking block can run
 * to hundreds of thousands of characters, and past roughly 150k that per-frame
 * cost alone overruns the 16.7ms budget.
 *
 * This splits the body at a paragraph boundary at least `windowChars` back from
 * the write head:
 *
 *   <span>{prefix}</span>   frozen; React sees the same string and skips it
 *   <span>{tail}</span>     the only node rewritten per frame
 *
 * {@link revealTailBoundary} finds the seam by scanning BACKWARD from the write
 * head and returns only an INDEX, so probing it every frame allocates nothing
 * and never walks more than `windowChars`. The prefix itself is re-cut only when
 * that index actually moves — once per window of revealed text rather than once
 * per frame — and the caller keeps the resulting string by reference so React
 * sees an unchanged child and skips it.
 *
 * The split is invisible: both spans are inline, so `white-space`, wrapping and
 * text selection continue across the seam exactly as they did across one node.
 */

export const REVEAL_TAIL_WINDOW_CHARS = 2048

/**
 * Index at which the frozen prefix ends, chosen on a paragraph break at least
 * `windowChars` back from the end of `text`.
 *
 * Allocation-free and O(window): both backward scans stop at the floor, so a
 * multi-hundred-thousand-character body costs the same probe as a short one.
 * @param text - The full revealed text.
 * @param windowChars - Minimum size of the live tail.
 * @returns The prefix length, or 0 when the text is still inside its first
 * window or has no seam yet.
 */
export function revealTailBoundary(text: string, windowChars = REVEAL_TAIL_WINDOW_CHARS): number {
  if (text.length <= windowChars) return 0
  const floor = text.length - windowChars
  // Prefer a paragraph break, then any line break, so the seam never lands
  // mid-word. `lastIndexOf` walks backward from `floor` and stops there.
  let boundary = text.lastIndexOf('\n\n', floor)
  if (boundary < 0) boundary = text.lastIndexOf('\n', floor)
  return boundary < 0 ? 0 : boundary + 1
}

export interface RevealTail {
  /** Everything before the seam. Stable until the seam moves. */
  readonly prefix: string
  /** The live window the reveal is still writing into. */
  readonly tail: string
}

/**
 * Non-incremental convenience form of {@link revealTailBoundary}, for callers
 * that are not on the per-frame path (tests, one-shot reads).
 * @param text - The full revealed text.
 * @param windowChars - Minimum size of the live tail.
 * @returns The frozen prefix and live tail, or an empty prefix when there is no seam.
 */
export function splitRevealTail(text: string, windowChars = REVEAL_TAIL_WINDOW_CHARS): RevealTail {
  const boundary = revealTailBoundary(text, windowChars)
  if (boundary === 0) return { prefix: '', tail: text }
  return { prefix: text.slice(0, boundary), tail: text.slice(boundary) }
}

/** The frozen prefix plus the index it ends at, kept together by one state. */
export interface FrozenPrefix {
  readonly end: number
  readonly text: string
}
