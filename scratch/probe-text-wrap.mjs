#!/usr/bin/env node
/**
 * Does the flying text lay out the way the message bubble will?
 *
 * The capsule hands the text over to the native bubble at the end of the flight,
 * so the line breaks the user sees during the flight have to be the ones the
 * bubble ends up with. Reports, per millisecond, how many line boxes the flying
 * text occupies against the bubble it is landing in.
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
if (!chrome) throw new Error('Chrome or Edge is required for the text wrap probe')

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

const message = '这是一条很长的消息，用来检查飞行中的文字是否会像目标气泡那样自动换行，而不是一直挤在一行里面直到动画结束才突然折断。'.repeat(3)

try {
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html?history=6&ackMs=3000`)
  await page.waitForFunction(() => window.__dot?.ready)
  await page.evaluate(message => { window.__dot.send(message) }, message)
  await page.waitForSelector('[data-smooth-funnel-visual]')

  const flight = await page.evaluate(() => {
    const ghost = document.querySelector('[data-smooth-funnel-visual]')
    const label = document.querySelector('[data-smooth-funnel-label]')
    const text = document.querySelector('[data-smooth-funnel-text]')
    const runs = [ghost, label, text].flatMap(element => element.getAnimations())
    for (const run of runs) run.pause()
    const lines = (element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      return range.getClientRects().length
    }
    const rows = []
    const duration = runs[0].effect.getTiming().duration
    for (let ms = 0; ms <= duration; ms += 20) {
      for (const run of runs) run.currentTime = ms
      const box = text.getBoundingClientRect()
      rows.push({
        ms,
        lines: lines(text),
        height: box.height,
        width: box.width,
        scrollWidth: text.scrollWidth,
        labelHeight: Number.parseFloat(label.style.height),
        clipBottom: (() => {
          const clip = getComputedStyle(ghost).clipPath
          const open = clip.indexOf('inset(')
          const round = clip.indexOf(' round', open)
          const body = clip.slice(open + 6, round === -1 ? clip.indexOf(')', open) : round)
          return Number.parseFloat(body.trim().split(/\s+/)[2] ?? '0') || 0
        })(),
      })
    }
    for (const run of runs) run.cancel()
    return rows
  })

  const landed = await page.evaluate(() => {
    const bubble = [...document.querySelectorAll('.row.user')].at(-1)?.querySelector('.host_bubble')
    if (bubble === null) return null
    const range = document.createRange()
    range.selectNodeContents(bubble)
    return {
      lines: range.getClientRects().length,
      height: bubble.getBoundingClientRect().height,
      width: bubble.getBoundingClientRect().width,
      whiteSpace: getComputedStyle(bubble).whiteSpace,
    }
  })

  console.log(`flying text: ${JSON.stringify(flight[0])}\n`)
  console.log('   ms | lines  textW  textH | labelH  clipCut | visibleH')
  for (const row of flight) {
    console.log(`${String(row.ms).padStart(5)} | ${String(row.lines).padStart(5)} ${row.width.toFixed(0).padStart(6)}`
      + ` ${row.height.toFixed(0).padStart(6)} | ${row.labelHeight.toFixed(0).padStart(6)}`
      + ` ${row.clipBottom.toFixed(0).padStart(7)} | ${(row.height - row.clipBottom).toFixed(0).padStart(9)}`)
  }
  console.log(`\nlanded bubble: ${JSON.stringify(landed)}`)
} finally {
  await browser.close()
  server.close()
}