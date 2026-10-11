#!/usr/bin/env node
/**
 * Thinking-path frame-drop measurement.
 *
 * Drives `repro/perf-think.html` — a page that mounts the EXACT hook set the
 * Think disclosure runs while reasoning streams (reveal cadence + logarithmic
 * tail fade + summary scan + think-body bottom scroll + conversation follow),
 * and reports the frame-delta distribution while thinking streams.
 *
 * The interesting axis is `--chars`: the logarithmic-fade controller re-derives
 * its root's whole text on every reconcile, so per-frame cost is expected to
 * grow with how much thinking text has accumulated. A flat column means the
 * controller is windowed; a growing column means it is not.
 *
 * Usage:
 *   node scripts/measure-think.mjs [--chars 2000,20000,80000] [--blocks 1]
 *                                  [--cps 600] [--duration-ms 2000] [--json]
 *
 * This is a MEASUREMENT tool, not a gate: it exits non-zero only when the
 * harness itself fails, never because a number is slow.
 */
import { chromium } from 'playwright-core'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const json = args.includes('--json')

function flagValue(name) {
  const index = args.indexOf(name)
  if (index === -1) return null
  const value = args[index + 1]
  return value === undefined || value.startsWith('--') ? null : value
}

function numberFlag(name, fallback) {
  const raw = flagValue(name)
  if (raw === null) return fallback
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

const charCounts = (() => {
  const raw = flagValue('--chars')
  if (raw === null) return [2000, 20000, 80000]
  const parsed = raw
    .split(',')
    .map(part => Number(part.trim()))
    .filter(value => Number.isFinite(value) && value > 0)
  return parsed.length > 0 ? parsed : [2000, 20000, 80000]
})()
const blocks = numberFlag('--blocks', 1)
const cps = numberFlag('--cps', 600)
const durationMs = numberFlag('--duration-ms', 2000)
/**
 * A/B switch: `all` is the shipped composition; each `no-*` mode drops one
 * suspect so the dropped frames can be attributed to a component instead of to
 * the page as a whole. Components are cumulative in the order listed here.
 */
const mode = flagValue('--mode') ?? 'all'
const MODES = {
  all: { fade: true, summaryScan: true, bodyScroll: true, followCommit: true, split: true },
  'no-split': { fade: true, summaryScan: true, bodyScroll: true, followCommit: true, split: false },
  'no-summary': { fade: true, summaryScan: false, bodyScroll: true, followCommit: true, split: true },
  'no-fade': { fade: false, summaryScan: true, bodyScroll: true, followCommit: true, split: true },
  'no-scroll': { fade: true, summaryScan: true, bodyScroll: false, followCommit: true, split: true },
  'no-follow': { fade: true, summaryScan: true, bodyScroll: true, followCommit: false, split: true },
  bare: { fade: false, summaryScan: false, bodyScroll: false, followCommit: false, split: false },
}
const options = MODES[mode]
if (options === undefined) {
  throw new Error(`unknown --mode ${mode} (expected one of ${Object.keys(MODES).join(', ')})`)
}
/** Where `repro/` lives: this repo, or an alternate checkout for A/B runs. */
const sourceRoot = flagValue('--src-root') ?? root

const log = line => { if (json) console.error(line); else console.log(line) }

/* ------------------------------------------------------------------- build */

log('Building thinking-path performance harness bundle...')
const bundle = await build({
  entryPoints: [join(sourceRoot, 'repro', 'perf-think.tsx')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  outfile: join(sourceRoot, 'repro', 'perf-think.bundle.js'),
  loader: { '.css': 'local-css' },
  alias: {
    '@deepseek-ai/dsh-client-ui-primitives': join(sourceRoot, 'repro', 'shims', 'primitives.tsx'),
    '@deepseek-ai/dsh-client-runtime': join(sourceRoot, 'repro', 'shims', 'client-runtime.ts'),
    '@deepseek-ai/dsh-client-runtime/client': join(sourceRoot, 'repro', 'shims', 'client-runtime.ts'),
  },
  nodePaths: [join(root, 'node_modules')],
  jsx: 'automatic',
  keepNames: true,
  logLevel: 'silent',
  write: false,
})

const bundleFiles = new Map(bundle.outputFiles.map(file => [file.path, file.contents]))

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const path = url.pathname === '/' ? 'perf-think.html' : url.pathname.replace(/^\//, '')
  try {
    const filePath = join(sourceRoot, 'repro', path)
    const inMemory = bundleFiles.get(filePath)
    if (inMemory !== undefined) {
      response.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream' })
      response.end(inMemory)
      return
    }
    if (existsSync(filePath)) {
      const data = await readFile(filePath)
      response.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream' })
      response.end(data)
      return
    }
    response.writeHead(404)
    response.end('Not found')
  } catch (error) {
    response.writeHead(500)
    response.end(String(error))
  }
})

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const pageUrl = `http://127.0.0.1:${server.address().port}/perf-think.html`

function findChromium() {
  const candidates = [
    process.env.CHROME_BIN,
    `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1208\\chrome-win64\\chrome.exe`,
    `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium_headless_shell-1208\\chrome-headless-shell-win64\\chrome-headless-shell.exe`,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/* -------------------------------------------------------------- statistics */

function summarize(frames) {
  const count = frames.length
  if (count === 0) return { count: 0, avg: 0, p95: 0, max: 0, long33: 0, long50: 0 }
  const sorted = [...frames].sort((a, b) => a - b)
  const rank = quantile => sorted[Math.min(count - 1, Math.max(0, Math.ceil(quantile * count) - 1))]
  const total = frames.reduce((sum, value) => sum + value, 0)
  return {
    count,
    avg: total / count,
    p95: rank(0.95),
    max: sorted[count - 1],
    long33: frames.filter(value => value > 33.4).length,
    long50: frames.filter(value => value > 50).length,
  }
}

const round = (value, digits = 2) => Number(value.toFixed(digits))

/* -------------------------------------------------------------------- run */

const results = []
let browser = null
let failure = null

try {
  const executablePath = findChromium()
  if (executablePath === null) {
    throw new Error('no Chromium executable found (set CHROME_BIN or install playwright chromium)')
  }
  browser = await chromium.launch({
    executablePath,
    headless: true,
    args: ['--force-device-scale-factor=1'],
  })

  log(`chromium: ${executablePath}`)
  log(`page:     ${pageUrl}`)
  log(`   source=${sourceRoot}`)
  log(`   blocks=${blocks}  cps=${cps}  duration=${durationMs}ms  mode=${mode}`)
  log('='.repeat(104))

  for (const chars of charCounts) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(String(error)))
    await page.goto(pageUrl, { waitUntil: 'load' })
    await page.waitForFunction(() => typeof window.__thinkMount === 'function')

    await page.evaluate(
      ([chars, blocks, options]) => window.__thinkMount({ chars, blocks, ...options }),
      [chars, blocks, options],
    )

    const stats = await page.evaluate(async ([cps, durationMs]) => {
      await window.__thinkStream({ cps, durationMs })
      return window.__thinkStats()
    }, [cps, durationMs])

    const baseline = summarize(stats.baseline)
    const stream = summarize(stats.stream)
    const row = {
      chars,
      blocks,
      mode,
      baselineAvg: round(baseline.avg),
      streamAvg: round(stream.avg),
      streamP95: round(stream.p95),
      streamMax: round(stream.max),
      streamOver33: stream.long33,
      streamOver50: stream.long50,
      droppedPct: stream.count === 0 ? 0 : round((stream.long33 / stream.count) * 100, 1),
      fadeReconcileCalls: stats.fade.reconcileCalls,
      fadeReconcilePasses: stats.fade.reconcilePasses,
      fadeNodeScans: stats.fade.nodeScans,
      pageErrors,
    }
    results.push(row)
    log(
      `[${mode.padEnd(10)}] chars=${String(chars).padStart(6)}  base=${String(row.baselineAvg).padStart(6)}ms  ` +
      `stream avg=${String(row.streamAvg).padStart(6)}ms p95=${String(row.streamP95).padStart(6)}ms ` +
      `max=${String(row.streamMax).padStart(6)}ms  >33ms=${String(row.droppedPct).padStart(5)}%  ` +
      `fade passes=${String(row.fadeReconcilePasses).padStart(5)} scans=${String(row.fadeNodeScans).padStart(4)}` +
      (pageErrors.length > 0 ? `  ERRORS=${pageErrors.length}` : ''),
    )
    if (pageErrors.length > 0) log(`   page errors: ${pageErrors.slice(0, 3).join(' | ')}`)
    await page.close()
  }

  log('='.repeat(104))
  const worst = results.reduce((a, b) => (b.droppedPct > a.droppedPct ? b : a))
  log(`worst dropped-frame rate: ${worst.droppedPct}% at chars=${worst.chars}`)
  log('Read the chars axis: a per-frame cost that grows with chars is the fade')
  log('controller re-deriving the root text, not vsync pacing.')
} catch (error) {
  failure = error
  log(`FAILED: ${error?.stack ?? error}`)
} finally {
  await browser?.close()
  server.close()
}

if (json) console.log(JSON.stringify({ results, error: failure ? String(failure) : null }, null, 2))
process.exit(failure ? 1 : 0)
