import { expect, it } from 'vitest'
import {
  THINK_TAIL_MAX_GLIDE_PX,
  THINK_TAIL_SETTLE_PX,
  THINK_TAIL_VELOCITY_TAU_MS,
  thinkTailFrame,
  thinkTailGlides,
} from '../components/smooth-stream/src/client/thinkTailGlide.ts'

/** One 60Hz frame. */
const FRAME_MS = 1000 / 60
/** One wrapped line of the reasoning body. */
const LINE_PX = 20
/** The capped reasoning box's visible height. */
const VIEWPORT_PX = 300
/** Frames to ignore before measuring: the pace estimate starts from nothing. */
const WARMUP_FRAMES = 120

interface Run {
  readonly steps: readonly number[]
  readonly lags: readonly number[]
  readonly velocities: readonly number[]
  readonly scrollTop: number
}

/**
 * Drive the real per-frame decision at a steady reveal pace: one wrapped line
 * every `msPerLine`.
 */
function run(frames: number, msPerLine: number): Run {
  let scrollHeight = VIEWPORT_PX
  let scrollTop = 0
  let state = { lastMs: 0, velocity: 0, scrollHeight: VIEWPORT_PX }
  let now = 1000
  const steps: number[] = []
  const lags: number[] = []
  const velocities: number[] = []
  const framesPerLine = Math.max(1, Math.round(msPerLine / FRAME_MS))
  for (let frame = 0; frame < frames; frame += 1) {
    if (frame > 0 && frame % framesPerLine === 0) scrollHeight += LINE_PX
    const before = scrollTop
    const out = thinkTailFrame(
      state,
      { scrollTop, scrollHeight, clientHeight: VIEWPORT_PX, reduced: false },
      now,
    )
    state = { lastMs: out.lastMs, velocity: out.velocity, scrollHeight: out.scrollHeight }
    if (out.write !== null) scrollTop = out.write
    steps.push(scrollTop - before)
    lags.push(scrollHeight - scrollTop - VIEWPORT_PX)
    velocities.push(out.velocity)
    now += FRAME_MS
  }
  return { steps, lags, velocities, scrollTop }
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

it('moves at the reveal pace instead of gliding a line and then idling', () => {
  // One line every 500ms is 40px/s, i.e. ~0.67px per 60Hz frame. The tail has to
  // crawl continuously at that pace: a burst of a fifth of a line followed by
  // idle frames is exactly the "一顿一顿" a fixed-time-constant chase produces.
  const { steps } = run(420, 500)
  const steady = steps.slice(WARMUP_FRAMES)
  // No frame may move a meaningful fraction of a line, ever.
  expect(Math.max(...steady)).toBeLessThan(LINE_PX / 4)
  // The common case must be a slow crawl, not an occasional lurch.
  const sorted = [...steady].sort((a, b) => a - b)
  const p95 = sorted[Math.floor(sorted.length * 0.95)]!
  expect(p95).toBeLessThan(LINE_PX / 8)
})

it('holds the tail within about a line at any reveal pace', () => {
  for (const msPerLine of [1200, 500, 200, 80]) {
    const { lags } = run(420, msPerLine)
    expect(Math.max(...lags.slice(WARMUP_FRAMES))).toBeLessThan(LINE_PX * 1.5)
  }
})

it('learns the growth rate it is fed and keeps it across quiet frames', () => {
  // 20px per 500ms = 0.04px/ms. The estimate must land near the true rate.
  const { velocities } = run(420, 500)
  const settled = median(velocities.slice(WARMUP_FRAMES))
  expect(settled).toBeGreaterThan(0.03)
  expect(settled).toBeLessThan(0.05)
})

it('advances on the glide first frame, which has no previous timestamp', () => {
  // A glide starts from a commit, so it has no previous stamp. Treating that as
  // zero elapsed time would return no motion, the caller would stop scheduling,
  // and the tail would never follow at all.
  const out = thinkTailFrame(
    { lastMs: 0, velocity: 0, scrollHeight: VIEWPORT_PX },
    { scrollTop: 0, scrollHeight: VIEWPORT_PX + LINE_PX, clientHeight: VIEWPORT_PX, reduced: false },
    1000,
  )
  expect(out.again).toBe(true)
  expect(out.lastMs).toBe(1000)
  expect(out.write).toBeGreaterThan(0)
  expect(out.write!).toBeLessThanOrEqual(LINE_PX)
})

it('keeps the learned pace when the tail settles, so a pause does not restart it', () => {
  // Pinned with nothing pending: no write, no re-arm, but the estimate survives.
  const settled = thinkTailFrame(
    { lastMs: 5000, velocity: 0.04, scrollHeight: 400 },
    { scrollTop: 100, scrollHeight: 400, clientHeight: VIEWPORT_PX, reduced: false },
    5016,
  )
  expect(settled.write).toBeNull()
  expect(settled.again).toBe(false)
  // The estimate decays toward the observed growth (none, here) instead of being
  // frozen, so it is close to — but not exactly — the incoming pace.
  expect(settled.velocity).toBeGreaterThan(0)
  expect(settled.velocity).toBeLessThan(0.04)
  expect(settled.lastMs).toBe(5016)
})

it('lands a mount and snaps under reduced motion instead of gliding', () => {
  const mount = thinkTailFrame(
    { lastMs: 0, velocity: 0, scrollHeight: VIEWPORT_PX },
    { scrollTop: 0, scrollHeight: 4000, clientHeight: VIEWPORT_PX, reduced: false },
    1000,
  )
  expect(mount).toEqual({ write: 4000, lastMs: 0, velocity: 0, scrollHeight: 4000, again: false })

  const reduced = thinkTailFrame(
    { lastMs: 0, velocity: 0.05, scrollHeight: VIEWPORT_PX },
    { scrollTop: 0, scrollHeight: VIEWPORT_PX + LINE_PX, clientHeight: VIEWPORT_PX, reduced: true },
    1000,
  )
  expect(reduced.write).toBe(VIEWPORT_PX + LINE_PX)
  expect(reduced.again).toBe(false)
  expect(reduced.velocity).toBe(0)
})

it('glides a wrap, but lands a mount that starts behind the tail', () => {
  // A wrap is one line inside a 300px box.
  expect(thinkTailGlides(LINE_PX, VIEWPORT_PX)).toBe(true)
  // A mount or restore several viewports back is not motion to animate.
  expect(thinkTailGlides(4000, VIEWPORT_PX)).toBe(false)
  // A fast provider can append several lines in one commit; that burst must
  // land immediately instead of leaving the newest text below the box while
  // the glide catches up.
  expect(thinkTailGlides(200, VIEWPORT_PX)).toBe(false)
  expect(thinkTailGlides(THINK_TAIL_MAX_GLIDE_PX, VIEWPORT_PX)).toBe(true)
  // Degenerate geometry never starts a glide.
  expect(thinkTailGlides(LINE_PX, 0)).toBe(false)
  expect(thinkTailGlides(0, VIEWPORT_PX)).toBe(false)
  expect(THINK_TAIL_SETTLE_PX).toBeLessThan(1)
})

it('keeps a usable time constant for the growth estimate', () => {
  // The estimate must average several wraps rather than track a single one.
  expect(THINK_TAIL_VELOCITY_TAU_MS).toBeGreaterThanOrEqual(150)
})
