#!/usr/bin/env node
/**
 * Width profile of the send flight for a geometry measured off the real DSH:
 * a long message whose capsule travels mostly vertically (composer at the
 * bottom of the column, a tall bubble just above it) while the horizontal gap
 * between their left edges is small.
 *
 * Usage: node scratch/flight-profile.mjs [--json]
 */
import { createSendFlight } from '../src/client/sendFlightGeometry.ts'

const CASES = [
  {
    label: 'long text, real DSH 1280x900 (measured 2026-10-14)',
    // composer card (includes its 16px gutters) measured before the flight
    from: { left: 420.5, top: 794, right: 1132.5, width: 712, height: 98 },
    // durable/echo user bubble: 477.36 wide, 570 tall, right-aligned
    target: { left: 639.14, top: 92, right: 1116.5, width: 477.36, height: 570 },
  },
  {
    label: 'short text, real DSH 1280x900 (composer 712 -> bubble 60)',
    from: { left: 420.5, top: 794, right: 1132.5, width: 712, height: 98 },
    target: { left: 1056.5, top: 750, right: 1116.5, width: 60, height: 36 },
  },
  {
    label: 'short text, above the composer (bubble 120, dy 300)',
    from: { left: 70, top: 700, right: 806, width: 736, height: 60 },
    target: { left: 650, top: 400, right: 770, width: 120, height: 44 },
  },
]

const json = process.argv.includes('--json')
const report = []
for (const testCase of CASES) {
  const sampleAt = createSendFlight(testCase.from, testCase.target, testCase.from.width)
  const frames = []
  for (let index = 0; index <= 100; index++) {
    const time = index / 100
    const sample = sampleAt(time)
    frames.push({ time, x: sample.x, width: sample.width, height: sample.height })
  }
  const widths = frames.map(frame => frame.width)
  const xs = frames.map(frame => frame.x)
  const targetWidth = testCase.target.right - testCase.target.left
  const minWidth = Math.min(...widths)
  const overshootX = Math.max(...xs) - Math.max(testCase.from.left, testCase.target.left)
  report.push({
    label: testCase.label,
    landingWidth: Math.round(targetWidth * 100) / 100,
    startWidth: Math.round(widths[0] * 100) / 100,
    minWidth: Math.round(minWidth * 100) / 100,
    narrowestBelowLanding: Math.round((targetWidth - minWidth) * 100) / 100,
    leftEdgeOvershootPx: Math.round(overshootX * 100) / 100,
    finalWidth: Math.round(widths.at(-1) * 100) / 100,
    monotoneWidth: widths.every((value, index) => index === 0 || value <= widths[index - 1] + 0.01),
    samples: frames.filter((_, index) => index % 10 === 0)
      .map(frame => `${frame.time.toFixed(1)}:x=${frame.x.toFixed(1)},w=${frame.width.toFixed(1)}`),
  })
}
if (json) console.log(JSON.stringify(report, null, 2))
else for (const entry of report) {
  console.log(`\n${entry.label}`)
  console.log(`  start ${entry.startWidth}  landing ${entry.landingWidth}  narrowest ${entry.minWidth}` +
    `  below landing by ${entry.narrowestBelowLanding}  x-overshoot ${entry.leftEdgeOvershootPx}px` +
    `  monotone ${entry.monotoneWidth}`)
  console.log(`  ${entry.samples.join('  ')}`)
}
