#!/usr/bin/env node
/**
 * Ground truth for the send capsule, and the regression check for the flying
 * text riding the capsule's visible edge.
 *
 * The flight is paused and stepped in 1ms increments rather than sampled from
 * rAF, which removes frame-scheduling noise and yields the exact curve a browser
 * interpolates — the only way to tell a real motion discontinuity from a dropped
 * frame. Drift is the distance between the capsule's visible left edge and the
 * first glyph of the flying text; it must stay at zero for the whole flight.
 *
 * Usage: node scratch/probe-text-slide.mjs [dot-message.html query]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { join, extname } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, '')
const chrome = [process.env.DSH_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(path => path && existsSync(path))
if (!chrome) throw new Error('Chrome or Edge is required for the text probe')

const query = process.argv[2] ?? 'history=12&ackMs=1200'
await build({ entryPoints: [join(root, 'repro/dot-message.ts')], bundle: true,
  format: 'esm', platform: 'browser', target: 'chrome120',
  outfile: join(root, 'repro/dot-message.bundle.js'), logLevel: 'warning' })
const mime = { '.html': 'text/html', '.js': 'text/javascript' }
const server = createServer((request, response) => {
  try {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    const body = readFileSync(join(root, 'repro', pathname === '/' ? 'dot-message.html' : pathname.slice(1)))
    response.writeHead(200, { 'content-type': mime[extname(pathname)] ?? 'application/octet-stream' })
    response.end(body)
  } catch { response.writeHead(404); response.end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const browser = await chromium.launch({ executablePath: chrome, headless: true })
const page = await browser.newPage({ viewport: { width: 846, height: 700 } })
page.on('pageerror', error => console.error('pageerror', String(error)))

try {
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html?${query}`)
  await page.waitForFunction(() => window.__dot?.ready)
  await page.locator('#send').click()
  await page.waitForSelector('[data-smooth-funnel-visual]')

  const keyframes = await page.evaluate(() => {
    const ghost = document.querySelector('[data-smooth-funnel-visual]')
    const text = document.querySelector('[data-smooth-funnel-text]')
    return {
      duration: ghost.getAnimations()[0].effect.getTiming().duration,
      ghost: ghost.getAnimations()[0].effect.getKeyframes().map(frame => ({
        offset: frame.offset, easing: frame.easing,
        transform: frame.transform, clipPath: frame.clipPath,
      })),
      text: text.getAnimations()[0].effect.getKeyframes().map(frame => ({
        offset: frame.offset, easing: frame.easing, transform: frame.transform,
      })),
    }
  })
  console.log(`duration=${keyframes.duration}ms`)
  console.log('\ncapsule (ghost) keyframes:')
  for (const frame of keyframes.ghost) {
    console.log(`  offset ${String(frame.offset).padEnd(6)} easing ${String(frame.easing).padEnd(34)} ${String(frame.transform).padEnd(30)} ${frame.clipPath ?? ''}`)
  }
  console.log('\nflying text keyframes:')
  for (const frame of keyframes.text) {
    console.log(`  offset ${String(frame.offset).padEnd(6)} easing ${String(frame.easing).padEnd(34)} ${frame.transform}`)
  }

  const sweep = await page.evaluate(() => {
    const ghost = document.querySelector('[data-smooth-funnel-visual]')
    const label = document.querySelector('[data-smooth-funnel-label]')
    const text = document.querySelector('[data-smooth-funnel-text]')
    const runs = [ghost, label, text, ghost.closest('.row.user')?.querySelector('.host_bubble')]
      .flatMap(element => element?.getAnimations() ?? [])
    for (const run of runs) run.pause()
    // Same parsing the plugin uses: cut at ` round` first, then index the four
    // inset sides. Filtering tokens instead reads the corner radius as the left
    // inset whenever Chromium serializes a clip with only three sides.
    const clipLeftOf = (element) => {
      const clip = getComputedStyle(element).clipPath
      const open = clip.indexOf('inset(')
      if (open === -1) return 0
      const round = clip.indexOf(' round', open)
      const body = clip.slice(open + 'inset('.length, round === -1 ? clip.indexOf(')', open) : round)
      const parts = body.trim().split(/\s+/)
      if (parts.length < 3) return 0
      return Number.parseFloat(parts[3] ?? '0') || 0
    }
    const rows = []
    const duration = runs[0].effect.getTiming().duration
    for (let ms = 0; ms <= duration; ms += 1) {
      for (const run of runs) run.currentTime = ms
      const box = ghost.getBoundingClientRect()
      const ink = text.getBoundingClientRect()
      rows.push({
        ms,
        clipLeft: clipLeftOf(ghost),
        textX: new DOMMatrixReadOnly(getComputedStyle(text).transform).m41,
        lift: new DOMMatrixReadOnly(getComputedStyle(ghost).transform).m42,
        edgeScreen: box.left + clipLeftOf(ghost),
        inkLeft: ink.left,
      })
    }
    for (const run of runs) run.cancel()
    return rows
  })

  let maxDrift = 0
  let maxSlide = 0
  let minSlide = Infinity
  const liftSpeeds = sweep.slice(1).map((frame, index) =>
    (sweep[index].lift - frame.lift) / (frame.ms - sweep[index].ms))
  const maxLiftSpeed = Math.max(...liftSpeeds)
  // The largest speed change inside a single millisecond: the only thing the eye
  // reads as a stutter, and the number a waypoint retune has to be judged on.
  const liftJump = Math.max(...liftSpeeds.slice(1).map((speed, index) =>
    Math.abs(speed - liftSpeeds[index])))
  for (let index = 1; index < sweep.length; index += 1) {
    maxDrift = Math.max(maxDrift, Math.abs(sweep[index].inkLeft - sweep[index].edgeScreen))
    maxSlide = Math.max(maxSlide, sweep[index].textX - sweep[index - 1].textX)
    minSlide = Math.min(minSlide, sweep[index].textX - sweep[index - 1].textX)
  }
  console.log('\nswept curve, 1ms steps:')
  console.log('   ms |  clipLeft  textX | drift | lift  liftSpeed')
  for (const frame of sweep.filter(frame => frame.ms % 20 === 0)) {
    const index = sweep.indexOf(frame)
    const speed = index === 0 ? 0 : liftSpeeds[index - 1]
    console.log(`${String(frame.ms).padStart(5)} | ${frame.clipLeft.toFixed(1).padStart(8)} ${frame.textX.toFixed(1).padStart(6)} |`
      + ` ${(frame.inkLeft - frame.edgeScreen).toFixed(2).padStart(5)} | ${frame.lift.toFixed(2).padStart(5)} ${speed.toFixed(3).padStart(8)}`)
  }
  console.log(`\ntext drift from the visible edge: max ${maxDrift.toFixed(2)}px`)
  console.log(`text slide per ms: min ${minSlide.toFixed(2)}  max ${maxSlide.toFixed(2)} (negative = slides backwards)`)
  console.log(`lift speed: max ${maxLiftSpeed.toFixed(3)} px/ms, frame-to-frame jump ${liftJump.toFixed(3)} px/ms`)
  console.log(`lift: ${sweep[0].lift.toFixed(2)} -> ${sweep.at(-1).lift.toFixed(2)} px`)
} finally {
  await browser.close()
  server.close()
}