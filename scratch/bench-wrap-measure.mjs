#!/usr/bin/env node
/**
 * Per-probe cost of the two ways to count a wrapped paragraph's lines in the
 * browser: enumerating Range.getClientRects() (what measureWrap does today) and
 * reading the ruler's own height (one rect). Runs against the repro harness so
 * no DSH host is needed.
 *
 * Usage: node scratch/bench-wrap-measure.mjs [chars] [probes]
 */
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const chars = Number(process.argv[2] ?? 2400)
const probes = Number(process.argv[3] ?? 120)
const chrome = [process.env.DSH_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(path => path && existsSync(path))
if (!chrome) throw new Error('Chrome or Edge is required')

const mime = { '.html': 'text/html', '.js': 'text/javascript' }
const server = createServer((request, response) => {
  try {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    const file = join(root, 'repro', pathname === '/' ? 'dot-message.html' : pathname.slice(1))
    const body = readFileSync(file)
    response.writeHead(200, { 'content-type': mime[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' })
    response.end(body)
  } catch { if (!response.headersSent) response.writeHead(404); response.end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--force-device-scale-factor=1'] })
const page = await browser.newPage({ viewport: { width: 1100, height: 640 } })
try {
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html`)
  await page.waitForFunction(() => window.__dot?.ready)
  const message = '这是一条用于验证发送动画宽度行为的超长消息。'.repeat(Math.ceil(chars / 23))
  const result = await page.evaluate(({ message, probes }) => {
    const flow = document.querySelector('[data-chat-flow]')
    const bubble = document.createElement('div')
    bubble.textContent = message
    bubble.style.cssText = 'max-width:100%;background:#e9edf5;padding:10px 16px;border-radius:20px;'
      + 'white-space:pre-wrap;word-break:break-word;font:14px/22px "Segoe UI","Microsoft YaHei",sans-serif;'
    flow.appendChild(bubble)
    const rect = bubble.getBoundingClientRect()
    const ruler = bubble.cloneNode(true)
    ruler.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;box-sizing:border-box;'
      + 'padding:10px 16px;white-space:pre-wrap;word-break:break-word;font:14px/22px "Segoe UI","Microsoft YaHei",sans-serif;'
      + `width:${rect.width}px`
    flow.appendChild(ruler)
    const range = document.createRange()
    range.selectNodeContents(ruler)
    const lineHeight = 22
    const chromeY = 20
    const widths = Array.from({ length: probes }, (_, index) => Math.round(rect.width - index * 1.4))
    const rectsMs = [], heightMs = [], counts = [], heights = []
    // Two independent passes: each method pays its own layout invalidation, so
    // neither is credited with a layout the other already forced.
    for (const width of widths) {
      ruler.style.width = `${width}px`
      const started = performance.now()
      counts.push([...range.getClientRects()].filter(item => item.height > 0).length)
      rectsMs.push(performance.now() - started)
    }
    for (const width of widths) {
      ruler.style.width = `${width}px`
      const started = performance.now()
      heights.push(Math.max(1, Math.round((ruler.getBoundingClientRect().height - chromeY) / lineHeight)))
      heightMs.push(performance.now() - started)
    }
    ruler.remove()
    bubble.remove()
    const total = values => Math.round(values.reduce((sum, value) => sum + value, 0) * 10) / 10
    return {
      messageLength: message.length,
      bubbleWidth: Math.round(rect.width * 10) / 10,
      probes: widths.length,
      rects: { totalMs: total(rectsMs), avgMs: Math.round(total(rectsMs) / widths.length * 1000) / 1000 },
      height: { totalMs: total(heightMs), avgMs: Math.round(total(heightMs) / widths.length * 1000) / 1000 },
      lineCounts: { min: Math.min(...counts), max: Math.max(...counts) },
      mismatch: counts.filter((value, index) => value !== heights[index]).length,
    }
  }, { message, probes })
  console.log(JSON.stringify(result, null, 2))
} finally {
  await page.close().catch(() => {})
  await browser.close().catch(() => {})
  server.close()
}
