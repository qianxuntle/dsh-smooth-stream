/**
 * repro/bubble-path-demo.html 中绿色场景的几何。
 *
 * 该 demo 用一条缓动曲线移动胶囊的右边缘，再由圆弧的左边缘推导出可见宽度。
 * 可见的左上角在两条轴上同样沿这条圆弧移动。
 *
 * demo 自身的场景只是一小段跳跃（其 composer 就在气泡正下方，因此弦基本是
 * 水平的）。真实发送并非如此：composer 位于会话记录底部，而气泡落在远高于
 * 它的位置，于是弦基本是垂直的，圆弧的控制手柄会越过气泡的左边缘。下面两处
 * 都让胶囊对其落点宽度保持诚实 —— 参见 `innerArc` 与 `createSendFlight`。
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

/** 目标重定向（retarget）在起点与终点处的附加速度均为零。 */
export function sendRetargetProgress(time: number, start: number): number {
  const u = clamp01((time - start) / Math.max(1e-6, 1 - start))
  return u * u * (3 - 2 * u)
}

/** 求解与 demo 相同的 cubic-bezier 缓动函数。 */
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
  // demo 的自动 beta 会让出发切线保持水平。
  const startAngle = angle + beta
  const endAngle = angle - beta
  const handle = beta < 1e-6 ? length / 3
    : (2 / 3) * length * Math.tan(beta / 2) / Math.sin(beta)
  // 调用方只读取这条曲线的 x：它表示胶囊的左边缘，宽度即为（右边缘 - x）。
  // 手柄长度随整条弦增长，而非随其水平跨度增长，因此当弦基本垂直时 ——
  // composer 在长会话记录的底部、气泡落点远在其上 —— 两个手柄会被甩出气泡
  // 左边缘数百像素。圆弧本身仍会停在目标点上，但在飞行的大部分时间里 x 已
  // 越过它即将落到的那个边缘，导致胶囊塌缩到远小于它即将移交文本的气泡宽度，
  // 把一条长消息挤进那个气泡从未有过的窄列。把手柄限制在两端点的跨度之内，
  // 可使水平边缘保持单调，宽度也就只能从 composer 的宽度过渡到气泡的宽度。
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
  const dx = from.right - target.right
  // 落点盒子是这次飞行必须终止于的宽度。胶囊仍在飞行途中时，气泡就已经以该
  // 宽度绘制完成，因此任何低于它的帧都会被读作用户自己的消息被挤进一个它从未
  // 有过的窄列。上面的钳制圆弧保证每一帧都不低于它 —— 水平边缘永远不会越过它
  // 所要落到的边缘 —— 这也让恢复的飞行（回显行退出、持久行进入）可以自由增长
  // 到比它继承的胶囊更宽的气泡，而不是直接吸附到该宽度。
  // 上限是这次飞行可绘制的最宽盒子：它起始时的盒子，或在重定向需要长入时更新为
  // 同样的落点宽度。
  const landing = Math.max(0, target.right - target.left)
  const ceiling = Math.max(boxWidth, landing)
  return time => {
    const progress = sendFlightEase(time)
    const point = path(progress)
    const tx = dx * (1 - progress)
    const ty = point.y - target.top
    // 以下是 demo 实际播放场景所用的公式。盒子的右边缘随 tx 移动；圆弧提供
    // 左边缘，因此宽度是二者的差值。
    const right = target.right + tx
    const width = Math.max(0, Math.min(ceiling, right - point.x))
    return {
      // 左边缘由宽度在右边缘之后留出，因此两者对盒子位置的描述永远不会矛盾
      //（demo 在其非圆弧场景中也用同样方式推导）。
      x: right - width, y: point.y,
      width,
      // 形状与位置同时结束；不会有提前停住高度、再在接近目标处单独做一次
      // 横向拉伸的情况。
      height: from.height + (target.height - from.height) * progress,
      tx, ty, progress,
    }
  }
}
