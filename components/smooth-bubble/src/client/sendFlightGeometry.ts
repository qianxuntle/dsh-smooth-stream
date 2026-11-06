/**
 * Geometry of the green scene in repro/bubble-path-demo.html.
 *
 * The demo moves the capsule's right edge with one timing curve, then derives
 * its visible width from the left edge of an arc. The visible top-left corner
 * follows that same arc on both axes.
 *
 * The demo's own scene is a short hop (its composer sits right under the bubble,
 * so the chord is mostly horizontal). Real sends are not: the composer is at the
 * bottom of the transcript and the bubble lands well above it, which makes the
 * chord mostly vertical and the arc's handles travel past the bubble's left
 * edge. Both places below keep the capsule honest about the width it lands in -
 * see `innerArc` and `createSendFlight`.
 */

export const SEND_FLIGHT_MS = 520

const ARC_SAMPLES = 400
const TIMING = [0.35, 0.2, 0.5, 1] as const

export interface FlightBox {
  left: number
  top: number
  right: number
  width: number
  height: number
}

export interface FlightSample {
  x: number
  y: number
  width: number
  height: number
  tx: number
  ty: number
  progress: number
}

interface Point { x: number; y: number }

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

/** A destination correction starts and ends at zero additional velocity. */
export function sendRetargetProgress(time: number, start: number): number {
  const u = clamp01((time - start) / Math.max(1e-6, 1 - start))
  return u * u * (3 - 2 * u)
}

/** Keep the original flight clock and velocity when the Host moves its target. */
export function retargetSendFlight(
  previous: (time: number) => FlightSample,
  start: number,
  target: FlightBox,
): (time: number) => FlightSample {
  const end = previous(1)
  const dx = target.left - end.x, dy = target.top - end.y
  const dw = target.width - end.width, dh = target.height - end.height
  return time => {
    const sample = previous(time)
    const correction = sendRetargetProgress(time, start)
    return {
      ...sample,
      x: sample.x + dx * correction,
      y: sample.y + dy * correction,
      width: Math.max(0, sample.width + dw * correction),
      height: Math.max(0, sample.height + dh * correction),
      tx: sample.tx + (dx + dw) * (correction - 1),
      ty: sample.ty + dy * (correction - 1),
    }
  }
}

/** Solve the same cubic-bezier timing function used by the demo. */
export function sendFlightEase(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  const [x1, y1, x2, y2] = TIMING
  const coef = (p1: number, p2: number): [number, number, number] =>
    [1 - 3 * p2 + 3 * p1, 3 * p2 - 6 * p1, 3 * p1]
  const [ax, bx, cx] = coef(x1, x2)
  const [ay, by, cy] = coef(y1, y2)
  const fx = (s: number): number => ((ax * s + bx) * s + cx) * s
  const fy = (s: number): number => ((ay * s + by) * s + cy) * s
  let lo = 0, hi = 1, s = t
  for (let i = 0; i < 60; i++) {
    if (fx(s) < t) lo = s
    else hi = s
    s = (lo + hi) / 2
  }
  return fy(s)
}

/** Fritsch-Carlson interpolation of the demo's height waypoints. */
function monotoneHeight(from: number, to: number): (progress: number) => number {
  const heightAt = (remaining: number): number => to + remaining * (from - to)
  const points = [
    [0, from], [0.18, heightAt(0.42)], [0.42, heightAt(0.12)],
    [0.68, to], [1, to],
  ] as const
  const n = points.length
  const dx: number[] = [], slopes: number[] = []
  for (let i = 0; i < n - 1; i++) {
    dx[i] = points[i + 1]![0] - points[i]![0]
    slopes[i] = (points[i + 1]![1] - points[i]![1]) / dx[i]!
  }
  const c = new Array<number>(n).fill(0)
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1]! * slopes[i]! <= 0) continue
    const w1 = 2 * dx[i]! + dx[i - 1]!
    const w2 = dx[i]! + 2 * dx[i - 1]!
    c[i] = (w1 + w2) / (w1 / slopes[i - 1]! + w2 / slopes[i]!)
  }
  return progress => {
    const x = clamp01(progress)
    if (x <= 0) return from
    if (x >= 1) return to
    let i = 0
    while (i < n - 2 && x > points[i + 1]![0]) i++
    const h = dx[i]!
    const u = (x - points[i]![0]) / h
    const u2 = u * u, u3 = u2 * u
    return (2 * u3 - 3 * u2 + 1) * points[i]![1]
      + (u3 - 2 * u2 + u) * h * c[i]!
      + (-2 * u3 + 3 * u2) * points[i + 1]![1]
      + (u3 - u2) * h * c[i + 1]!
  }
}

function innerArc(from: Point, to: Point): (progress: number) => Point {
  const dx = to.x - from.x, dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (length < 0.01 || dx <= 0) {
    return progress => ({
      x: from.x + dx * clamp01(progress),
      y: from.y + dy * clamp01(progress),
    })
  }
  const angle = Math.atan2(dy, dx)
  const beta = Math.abs(angle)
  // The demo's auto beta makes the departure tangent horizontal.
  const startAngle = angle + beta
  const endAngle = angle - beta
  const handle = beta < 1e-6 ? length / 3
    : (2 / 3) * length * Math.tan(beta / 2) / Math.sin(beta)
  // Only this curve's x is read by the caller: it is the capsule's left edge, and
  // its width is (right edge - x). The handle length grows with the whole chord,
  // not with its horizontal span, so a chord that is mostly vertical - the
  // composer at the bottom of a long transcript, the bubble landing far above it -
  // throws both handles hundreds of pixels past the bubble's left edge. The arc
  // itself still ends on target, but for most of the flight x has passed the edge
  // it is landing on, which collapses the capsule far below the width of the
  // bubble it is about to hand the text to and squeezes a long message into a
  // column that bubble never has. Keeping the handles inside the endpoints' span
  // makes the horizontal edge monotone, so the width can only travel from the
  // composer's to the bubble's.
  const lowX = Math.min(from.x, to.x), highX = Math.max(from.x, to.x)
  const within = (value: number): number => Math.min(highX, Math.max(lowX, value))
  const c1 = {
    x: within(from.x + handle * Math.cos(startAngle)),
    y: from.y + handle * Math.sin(startAngle),
  }
  const c2 = {
    x: within(to.x - handle * Math.cos(endAngle)),
    y: to.y - handle * Math.sin(endAngle),
  }
  const cubic = (u: number): Point => {
    const v = 1 - u
    return {
      x: v * v * v * from.x + 3 * v * v * u * c1.x + 3 * v * u * u * c2.x + u * u * u * to.x,
      y: v * v * v * from.y + 3 * v * v * u * c1.y + 3 * v * u * u * c2.y + u * u * u * to.y,
    }
  }
  const raw: Point[] = [], cumulative = [0]
  for (let i = 0; i <= ARC_SAMPLES; i++) {
    raw.push(cubic(i / ARC_SAMPLES))
    if (i > 0) {
      const a = raw[i - 1]!, b = raw[i]!
      cumulative.push(cumulative[i - 1]! + Math.hypot(b.x - a.x, b.y - a.y))
    }
  }
  const total = cumulative[ARC_SAMPLES]!
  return progress => {
    const distance = clamp01(progress) * total
    let lo = 0, hi = ARC_SAMPLES
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1
      if (cumulative[mid]! <= distance) lo = mid
      else hi = mid
    }
    const span = cumulative[hi]! - cumulative[lo]! || 1
    const fraction = (distance - cumulative[lo]!) / span
    return {
      x: raw[lo]!.x + (raw[hi]!.x - raw[lo]!.x) * fraction,
      y: raw[lo]!.y + (raw[hi]!.y - raw[lo]!.y) * fraction,
    }
  }
}

export function createSendFlight(
  from: FlightBox, target: FlightBox, boxWidth: number,
): (time: number) => FlightSample {
  const path = innerArc({ x: from.left, y: from.top }, { x: target.left, y: target.top })
  const heightAt = monotoneHeight(from.height, target.height)
  const dx = from.right - target.right
  // The landing box is the width this flight has to end on. The bubble is already
  // painted at that width while the capsule is still in the air, so a frame below
  // it reads as the user's own message squeezed into a column it never has. The
  // clamped arc above keeps every frame at or above it - the horizontal edge can
  // never pass the edge it lands on - which also leaves a resumed flight (echo row
  // out, durable row in) free to grow into a bubble wider than the capsule it
  // inherited, instead of snapping to it.
  // The ceiling is the widest box the flight may paint: the one it started from,
  // or that same landing width once a retarget has to grow into it.
  const landing = Math.max(0, target.right - target.left)
  const ceiling = Math.max(boxWidth, landing)
  return time => {
    const progress = sendFlightEase(time)
    const point = path(progress)
    const tx = dx * (1 - progress)
    const ty = point.y - target.top
    // These are the demo's played-scene equations. The box's right edge moves
    // with tx; the arc supplies its left edge, so width is their difference.
    const right = target.right + tx
    const width = Math.max(0, Math.min(ceiling, right - point.x))
    return {
      // The left edge is what the width leaves behind the right edge, so the two
      // can never disagree about where the box is (the demo derives it the same
      // way in its non-arc scene).
      x: right - width, y: point.y,
      width,
      height: heightAt(progress),
      tx, ty, progress,
    }
  }
}
