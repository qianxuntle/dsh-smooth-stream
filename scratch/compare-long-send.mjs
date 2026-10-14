#!/usr/bin/env node
/**
 * Compare a capsule's width against the bubble it lands in, for one or more
 * probe timelines. Prints the width the bubble settles at, the capsule's
 * narrowest frame, and how far below the bubble that frame fell.
 *
 * Usage: node scratch/compare-long-send.mjs repro/artifacts/long-send-timeline-*.json
 */
import { readFileSync } from 'node:fs'

const files = process.argv.slice(2)
const rows = []
for (const file of files) {
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const samples = data.samples
  const settle = samples.filter(sample => sample.t >= data.sentAt + 900).at(-1)
  const bubble = settle?.rows.at(-1)?.bubble ?? null
  const flight = samples.filter(sample => sample.t >= data.sentAt && sample.ghost !== null)
  const widths = flight.map(sample => sample.ghost.width)
  const below = widths.filter(width => bubble !== null && width < bubble.width - 0.5)
  rows.push({
    file: file.replace(/^.*[\\/]/, ''),
    chars: data.summary?.chars ?? null,
    history: data.summary?.historySends ?? 0,
    bubbleWidth: bubble === null ? null : Math.round(bubble.width * 100) / 100,
    bubbleTextWidth: bubble === null ? null : Math.round((bubble.width - 32) * 100) / 100,
    composerWidth: data.summary?.composer?.width ?? null,
    capsuleFrames: widths.length,
    capsuleFirst: widths.length === 0 ? null : Math.round(widths[0] * 100) / 100,
    capsuleLast: widths.length === 0 ? null : Math.round(widths.at(-1) * 100) / 100,
    capsuleMin: widths.length === 0 ? null : Math.round(Math.min(...widths) * 100) / 100,
    narrowestDeficit: bubble === null || widths.length === 0 ? null
      : Math.round((bubble.width - Math.min(...widths)) * 100) / 100,
    framesBelowBubble: below.length,
    monotoneNonIncreasing: widths.every((value, index) => index === 0 || value <= widths[index - 1] + 0.51),
    ghostParent: settle?.ghostCount ?? 0,
    pageErrors: data.summary?.errors ?? [],
  })
}
console.log(JSON.stringify(rows, null, 2))
