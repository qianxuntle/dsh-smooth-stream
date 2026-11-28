#!/usr/bin/env node
/**
 * Expanded-thinking frame-drop measurement.
 *
 * Drives `repro/perf-think-expand.html` — a page that mounts the plugin's REAL
 * engine (useConversationFollow through FollowHost, useSmoothStreamContent,
 * useLogarithmicFade, the shipped think-tail glide and the shipped chunked
 * body renderer) inside a REAL conversation port whose reasoning body is
 * EXPANDED with its default 300px cap, behind N history rows.
 *
 * The decisive metric is not the frame delta but the LAYOUT COUNT: Chromium's
 * `Performance.getMetrics` exposes `LayoutCount` and `RecalcStyleCount`, so
 * this tool measures exactly how many forced synchronous layouts and style
 * recalculations the engine triggers per frame. A well-behaved frame is 1
 * layout; every extra one is a read-after-write that made the browser
 * recompute the DOM again.
 *
 * Usage:
 *   node scripts/measure-think-expand.mjs [--chars 20000] [--rows 100]
 *                                        [--blocks 1] [--cps 600]
 *                                        [--duration-ms 3000] [--json]
 *                                        [--src-root <dir>]
 *
 * `--src-root` builds and serves `<dir>/repro/perf-think-expand.*` instead of
 * this repository's copy, so a pristine checkout can be measured side by side
 * with the working tree.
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

const chars = numberFlag('--chars', 20000)
const rows = numberFlag('--rows', 100)
const blocks = numberFlag('--blocks', 1)
const cps = numberFlag('--cps', 600)
const durationMs = numberFlag('--duration-ms', 3000)
const sourceRoot = flagValue('--src-root') ?? root

const log = line => { if (json) console.error(line); else console.log(line) }

/* ------------------------------------------------------------------- build */

log('Building expanded-thinking performance harness bundle...')
const bundle = await build({
  entryPoints: [join(sourceRoot, 'repro', 'perf-think-expand.tsx')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  outfile: join(sourceRoot, 'repro', 'perf-think-expand.bundle.js'),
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
  const path = url.pathname === '/' ? 'perf-think-expand.html' : url.pathname.replace(/^\//, '')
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
const query = new URLSearchParams()
for (const knob of ['mask', 'glide']) {
  const value = flagValue(`--${knob}`)
  if (value !== null) query.set(knob, value)
}
const queryString = query.toString()
const pageUrl = `http://127.0.0.1:${server.address().port}/perf-think-expand.html${queryString === '' ? '' : `?${queryString}`}`

function findChromium() {
  const candidates = [
    process.env.CHROME_BIN,
    `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1208\\chrome-win64\\chrome.exe`,
    `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium_headless_shell-1208\\chrome-headless-shell-win64\\chrome-headless-shell.exe`,
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/* -------------------------------------------------------------- statistics */

function summarize(frames) {
  const count = frames.length
  if (count === 0) return { count: 0, avg: 0, p95: 0, max: 0, long33: 0 }
  const sorted = [...frames].sort((a, b) => a - b)
  const rank = quantile => sorted[Math.min(count - 1, Math.max(0, Math.ceil(quantile * count) - 1))]
  const total = frames.reduce((sum, value) => sum + value, 0)
  return {
    count,
    avg: total / count,
    p95: rank(0.95),
    max: sorted[count - 1],
    long33: frames.filter(value => value > 33.4).length,
  }
}

const round = (value, digits = 2) => Number(value.toFixed(digits))

/* -------------------------------------------------------------------- run */

let browser = null
let failure = null
const results = []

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
  log(`   chars=${chars}  rows=${rows}  blocks=${blocks}  cps=${cps}  duration=${durationMs}ms`)
  log('='.repeat(112))

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(String(error)))
  await page.goto(pageUrl, { waitUntil: 'load' })
  await page.waitForFunction(() => typeof window.__thinkMount === 'function')

  await page.evaluate(
    ([chars, rows, blocks]) => window.__thinkMount({ chars, rows, blocks }),
    [chars, rows, blocks],
  )

  const client = await page.context().newCDPSession(page)
  await client.send('Performance.enable')

  // Count the DOM reads that can force a synchronous layout. In a headless
  // browser the frame budget is far larger than the real one, so frame time
  // alone cannot see the engine's per-frame DOM traffic; this can.
  await page.evaluate(() => {
    const w = window
    w.__probe = { reads: 0 }
    const proto = Element.prototype
    const patch = (name) => {
      const desc = Object.getOwnPropertyDescriptor(proto, name)
      if (desc === undefined || desc.get === undefined) return
      Object.defineProperty(proto, name, {
        configurable: true,
        get() { w.__probe.reads++; return desc.get.call(this) },
      })
    }
    for (const name of ['scrollHeight', 'clientHeight', 'offsetHeight', 'offsetWidth']) patch(name)
    const origRect = proto.getBoundingClientRect
    proto.getBoundingClientRect = function patched() { w.__probe.reads++; return origRect.call(this) }
  })

  const readMetrics = async () => {
    const { metrics } = await client.send('Performance.getMetrics')
    const map = {}
    for (const metric of metrics) map[metric.name] = metric.value
    return map
  }

  const before = await readMetrics()
  const beforeProbe = await page.evaluate(() => ({ ...window.__probe }))
  const stats = await page.evaluate(async ([cps, durationMs]) => {
    await window.__thinkStream({ cps, durationMs })
    return window.__thinkStats()
  }, [cps, durationMs])
  const after = await readMetrics()
  const afterProbe = await page.evaluate(() => ({ ...window.__probe }))

  const baseline = summarize(stats.baseline)
  const stream = summarize(stats.stream)
  const delta = key => (after[key] ?? 0) - (before[key] ?? 0)
  const frames = Math.max(1, stream.count)
  const row = {
    chars,
    rows,
    blocks,
    baselineAvg: round(baseline.avg),
    streamAvg: round(stream.avg),
    streamP95: round(stream.p95),
    streamMax: round(stream.max),
    droppedPct: stream.count === 0 ? 0 : round((stream.long33 / stream.count) * 100, 1),
    layouts: delta('LayoutCount'),
    layoutsPerFrame: round(delta('LayoutCount') / frames, 2),
    styleRecalcs: delta('RecalcStyleCount'),
    styleRecalcsPerFrame: round(delta('RecalcStyleCount') / frames, 2),
    layoutMs: round(delta('LayoutDuration') * 1000, 1),
    styleMs: round(delta('RecalcStyleDuration') * 1000, 1),
    scriptMs: round(delta('ScriptDuration') * 1000, 1),
    taskMs: round(delta('TaskDuration') * 1000, 1),
    readsPerFrame: round((afterProbe.reads - beforeProbe.reads) / frames, 1),
    totalReads: afterProbe.reads - beforeProbe.reads,
    pageErrors,
  }
  results.push(row)
  log(
    `[expand]  chars=${String(chars).padStart(6)} rows=${String(rows).padStart(4)}  ` +
    `base=${String(row.baselineAvg).padStart(6)}ms  ` +
    `stream avg=${String(row.streamAvg).padStart(6)}ms p95=${String(row.streamP95).padStart(6)}ms ` +
    `max=${String(row.streamMax).padStart(6)}ms  >33ms=${String(row.droppedPct).padStart(5)}%`,
  )
  log(
    `          layouts/frame=${String(row.layoutsPerFrame).padStart(6)} (${row.layouts})  ` +
    `styleRecalc/frame=${String(row.styleRecalcsPerFrame).padStart(6)} (${row.styleRecalcs})  ` +
    `layout=${row.layoutMs}ms style=${row.styleMs}ms script=${row.scriptMs}ms task=${row.taskMs}ms`,
  )
  log(
    `          layout-forcing READS/frame=${String(row.readsPerFrame).padStart(6)} (${row.totalReads} total)  ` +
    `<-- the plugin's per-frame DOM traffic`,
  )
  if (pageErrors.length > 0) log(`   page errors: ${pageErrors.slice(0, 3).join(' | ')}`)
  await page.close()

  log('='.repeat(112))
  log(`layouts/frame is the headline number: 1.0 is a clean frame; every extra`)
  log(`layout is a read-after-write that re-ran the browser's layout engine.`)
} catch (error) {
  failure = error
  log(`FAILED: ${error?.stack ?? error}`)
} finally {
  await browser?.close()
  server.close()
}

if (json) console.log(JSON.stringify({ results, error: failure ? String(failure) : null }, null, 2))
process.exit(failure ? 1 : 0)
