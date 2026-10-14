#!/usr/bin/env node
/**
 * Trace every bubble-shaped box across the send, from a
 * scratch/probe-send-anatomy.mjs timeline: which element is narrow, when, and
 * whether the flying capsule or a real bubble is the one that changes width.
 *
 * Usage: node scratch/analyze-send-anatomy.mjs repro/artifacts/long-send-timeline-anatomy-*.json
 */
import { readFileSync } from 'node:fs'

const shortClass = value => String(value).split(/\s+/)
  .map(name => name.replace(/^.*[_-]/, '').replace(/_[A-Za-z0-9]{5,}$/, ''))
  .join('.')

for (const file of process.argv.slice(2)) {
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const samples = data.samples
  const summary = data.summary
  // The capsule carries the bubble's own class, so a box that matches the
  // funnel's rect is the flying capsule, not a real bubble.
  const isGhostBox = (entry, sample) => sample.ghost !== null
    && Math.abs(entry.width - sample.ghost.width) < 0.02
    && Math.abs(entry.left - sample.ghost.left) < 0.02
  const lastSample = samples.at(-1)
  const settled = (lastSample.bubbles ?? []).filter(Boolean)
    .filter(entry => !isGhostBox(entry, lastSample))
  const settledBubble = settled.reduce((widest, entry) => widest === null || entry.width > widest.width ? entry : widest, null)
  const settledWidth = settledBubble?.width ?? null
  console.log(`\n=== ${file.replace(/^.*[\\/]/, '')} · ${summary.chars} chars · history ${summary.historySends}`)
  console.log(`settled bubbles: ${settled.map(entry => `${shortClass(entry.cls)}=${entry.width.toFixed(1)}`).join(' ')}`)
  console.log(`frame gaps: ${JSON.stringify(summary.frameGaps)}`)
  console.log(`long tasks (>50ms, relative to send): ${JSON.stringify(summary.longTasks)}`)

  const byClass = new Map()
  for (const sample of samples) {
    if (sample.t < data.sentAt - 800) continue
    const entries = [
      ...(sample.ghost === null ? [] : [{ cls: 'funnel-visual', width: sample.ghost.width,
        left: sample.ghost.left, right: sample.ghost.right, height: sample.ghost.height,
        inline: sample.ghost.style.width, opacity: sample.ghost.opacity, tag: 'DIV' }]),
      ...(sample.label === null ? [] : [{ cls: 'funnel-text', width: sample.label.width,
        left: sample.label.left, right: sample.label.right, height: sample.label.height,
        inline: sample.label.inlineWidth, opacity: sample.label.opacity, tag: 'SPAN' }]),
      ...(sample.bubbles ?? []).filter(Boolean).map(bubble => ({ cls: shortClass(bubble.cls),
        width: bubble.width, left: bubble.left, right: bubble.right, height: bubble.height,
        inline: bubble.inlineWidth, opacity: bubble.opacity, tag: bubble.tag })),
    ]
    for (const entry of entries) {
      const key = `${entry.tag}.${entry.cls}`
      const bucket = byClass.get(key) ?? { key, frames: 0, min: Infinity, max: 0, minAt: null,
        widths: new Set(), inline: new Set() }
      bucket.frames += 1
      if (entry.width < bucket.min) { bucket.min = entry.width; bucket.minAt = Math.round(sample.t - data.sentAt) }
      bucket.max = Math.max(bucket.max, entry.width)
      bucket.widths.add(Math.round(entry.width))
      if (entry.inline !== undefined && entry.inline !== null) bucket.inline.add(entry.inline)
      byClass.set(key, bucket)
    }
  }
  for (const bucket of [...byClass.values()].sort((a, b) => a.min - b.min)) {
    const inline = [...bucket.inline].slice(0, 4).join(' ')
    console.log(`  ${bucket.key.padEnd(34)} frames=${String(bucket.frames).padStart(3)}` +
      ` min=${bucket.min.toFixed(1)}@${bucket.minAt}ms max=${bucket.max.toFixed(1)}` +
      ` distinct=${bucket.widths.size}${inline === '' ? '' : ` inline=[${inline}]`}`)
  }

  const flight = samples.filter(sample => sample.t >= data.sentAt && sample.ghost !== null)
  const narrowest = flight.reduce((worst, sample) =>
    worst === null || sample.ghost.width < worst.ghost.width ? sample : worst, null)
  if (narrowest !== null && settledWidth !== null) {
    console.log(`  capsule narrowest ${narrowest.ghost.width.toFixed(1)}px at ` +
      `${Math.round(narrowest.t - data.sentAt)}ms (bubble ${settledWidth.toFixed(1)}px, ` +
      `deficit ${(settledWidth - narrowest.ghost.width).toFixed(1)}px)`)
    const below = flight.filter(sample => sample.ghost.width < settledWidth - 0.5).length
    console.log(`  frames with the capsule narrower than the bubble: ${below}/${flight.length}`)
    const last = flight.at(-1)
    console.log(`  last capsule frame: w=${last.ghost.width.toFixed(2)} left=${last.ghost.left.toFixed(2)}` +
      ` right=${(last.ghost.left + last.ghost.width).toFixed(2)} h=${last.ghost.height.toFixed(0)}` +
      ` label=${last.label === null ? 'n/a' : last.label.inlineWidth}`)
  }
}
