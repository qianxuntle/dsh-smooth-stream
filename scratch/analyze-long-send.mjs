#!/usr/bin/env node
/** Summarize a scratch/probe-long-send.mjs timeline. */
import { readFileSync } from 'node:fs'

const [, , file] = process.argv
const data = JSON.parse(readFileSync(file, 'utf8'))
const rows = []
for (const sample of data.samples) {
  const relatives = sample.rows.map(row => ({
    kind: row.kind,
    width: row.bubble ? Math.round(row.bubble.width * 10) / 10 : null,
    left: row.bubble ? Math.round(row.bubble.left * 10) / 10 : null,
    right: row.bubble ? Math.round(row.bubble.right * 10) / 10 : null,
    height: row.bubble ? Math.round(row.bubble.height) : null,
    text: row.textLength,
  }))
  rows.push({
    dt: Math.round(sample.t - data.sentAt),
    ghost: sample.ghost ? {
      w: Math.round(sample.ghost.width * 10) / 10,
      left: Math.round(sample.ghost.left * 10) / 10,
      right: Math.round(sample.ghost.right * 10) / 10,
      h: Math.round(sample.ghost.height),
      styleW: sample.ghost.style.width,
    } : null,
    label: sample.labelWidth,
    labelRect: sample.labelRect ? { w: Math.round(sample.labelRect.width), h: Math.round(sample.labelRect.height) } : null,
    composer: sample.composer ? { w: Math.round(sample.composer.width), h: Math.round(sample.composer.height), top: Math.round(sample.composer.top) } : null,
    input: sample.inputLength,
    rows: relatives,
  })
}
const before = rows.filter(row => row.dt < 0)
const flight = rows.filter(row => row.dt >= 0 && row.dt <= 700)
const after = rows.filter(row => row.dt > 700)
console.log('--- composer / input before send ---')
console.log(JSON.stringify(before.at(-1), null, 1))
console.log('--- flight timeline (every sample with a change, plus 8 evenly spaced) ---')
let last = ''
const timeline = []
for (const row of flight) {
  const signature = JSON.stringify([row.ghost?.w, row.ghost?.left, row.label, row.composer?.h,
    row.rows.map(entry => `${entry.kind}:${entry.width}`)])
  if (signature === last) continue
  last = signature
  timeline.push(row)
}
const step = Math.max(1, Math.ceil(timeline.length / 24))
for (let index = 0; index < timeline.length; index += step) {
  const row = timeline[index]
  console.log(`${String(row.dt).padStart(5)}ms ghost=${row.ghost ? `${row.ghost.w}x${row.ghost.h}@${row.ghost.left}..${row.ghost.right}` : '---'} label=${row.label} composer=${row.composer?.w}x${row.composer?.h} input=${row.input} rows=${JSON.stringify(row.rows.map(entry => `${entry.kind}:${entry.width}x${entry.height}@${entry.left}`))}`)
}
console.log('--- last flight sample ---')
console.log(JSON.stringify(timeline.at(-1), null, 1))
console.log('--- settled ---')
console.log(JSON.stringify(after.at(-1), null, 1))
const ghostWidths = flight.filter(row => row.ghost).map(row => row.ghost.w)
console.log('--- summary ---')
console.log(JSON.stringify({
  samples: rows.length,
  ghostFrames: ghostWidths.length,
  ghostFirst: ghostWidths[0], ghostLast: ghostWidths.at(-1),
  ghostMin: Math.min(...ghostWidths), ghostMax: Math.max(...ghostWidths),
  ghostMonotonicDecreasing: ghostWidths.every((value, index) => index === 0 || value <= ghostWidths[index - 1] + 0.51),
  bubbleWidthsAfter: [...new Set(after.map(row => row.rows.at(-1)?.width))],
  echoWidths: [...new Set(rows.map(row => row.rows.find(entry => entry.kind === 'echo')?.width).filter(value => value !== undefined))],
}, null, 1))
