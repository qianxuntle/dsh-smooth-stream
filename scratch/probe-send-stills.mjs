#!/usr/bin/env node
/**
 * Deterministic phase stills of the send flight, from the plugin's own repro
 * harness (repro/dot-message.html + repro/dot-message.ts).
 *
 * The capsule's Web Animation is paused and stepped to fixed phases, so a frame
 * means the same thing across builds and the width can be compared directly.
 * The echo row is kept alive (ackMs) so the whole flight belongs to one capsule.
 *
 * Usage: node scratch/probe-send-stills.mjs <outdir> [chars] [--label name]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const outDir = process.argv[2]
const chars = Number(process.argv[3] ?? 600)
const labelIndex = process.argv.indexOf('--label')
const label = labelIndex === -1 ? 'run' : process.argv[labelIndex + 1]
if (outDir === undefined) throw new Error('usage: probe-send-stills.mjs <outdir> [chars]')
mkdirSync(outDir, { recursive: true })

const chrome = [process.env.DSH_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(path => path && existsSync(path))
if (!chrome) throw new Error('Chrome or Edge is required')

await build({ entryPoints: [join(root, 'repro/dot-message.ts')], bundle: true,
  format: 'esm', platform: 'browser', target: 'chrome120',
  outfile: join(root, 'repro/dot-message.bundle.js'), logLevel: 'warning' })
const mime = { '.html': 'text/html', '.js': 'text/javascript' }
const server = createServer((request, response) => {
  try {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    const file = join(root, 'repro', pathname === '/' ? 'dot-message.html' : pathname.slice(1))
    const body = readFileSync(file)
    response.writeHead(200, { 'content-type': mime[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' })
    response.end(body)
  } catch {
    if (!response.headersSent) response.writeHead(404)
    response.end()
  }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

const PHASES = [0.1, 0.3, 0.5, 0.7, 0.9]
const browser = await chromium.launch({ executablePath: chrome, headless: true,
  args: ['--force-device-scale-factor=1', '--font-render-hinting=none'] })
const page = await browser.newPage({ viewport: { width: 1100, height: 640 } })
const errors = []
page.on('pageerror', error => errors.push(String(error).slice(0, 200)))
const message = '这是一条用于验证发送动画宽度行为的超长消息。'.repeat(Math.ceil(chars / 23))
const stills = []
try {
  // The echo row stays for the whole flight (ackMs), so every still belongs to
  // the same capsule and the same landing box.
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html?ackMs=30000`)
  await page.waitForFunction(() => window.__dot?.ready)
  await page.evaluate(text => window.__dot.send(text), message)
  await page.waitForSelector('[data-smooth-funnel-visual]', { timeout: 5000 })
  await page.waitForTimeout(60)
  for (const phase of PHASES) {
    const state = await page.evaluate(async phase => {
      const ghost = document.querySelector('[data-smooth-funnel-visual]')
      if (ghost === null) return null
      const animation = ghost.getAnimations()[0]
      if (animation === undefined) return null
      animation.pause()
      const duration = Number(animation.effect?.getTiming().duration ?? 520)
      animation.currentTime = phase * duration
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const rows = [...document.querySelectorAll('.row.user')]
      const bubble = rows.at(-1)?.querySelector('.host_bubble') ?? null
      const rect = ghost.getBoundingClientRect()
      const text = ghost.querySelector('[data-smooth-funnel-text]')
      return {
        phase,
        duration,
        ghost: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        textWidth: text === null ? null : Number.parseFloat(text.style.width),
        bubbleWidth: bubble === null ? null : bubble.getBoundingClientRect().width,
      }
    }, phase)
    if (state === null) continue
    stills.push(state)
    await page.screenshot({ path: join(outDir, `phase-${String(Math.round(phase * 100)).padStart(3, '0')}.png`) })
  }
  writeFileSync(join(outDir, 'stills.json'), JSON.stringify({ label, chars, message: message.length, stills, errors }, null, 2))
  console.log(JSON.stringify({ label, chars, stills, errors }, null, 2))
} finally {
  await page.close().catch(() => {})
  await browser.close().catch(() => {})
  server.close()
}
