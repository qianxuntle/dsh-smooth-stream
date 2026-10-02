#!/usr/bin/env node
/**
 * Long-transcript frame-drop measurement.
 *
 * Drives `repro/perf-long-transcript.html` — a page that mirrors the REAL
 * harness conversation port (no `[data-chat-transcript]`; the scrollport, the
 * flex flow, anchored history rows, the trailing `role="status"` row and the
 * sticky `[data-composer-seat]`), with the plugin's real `FollowHost` +
 * `useSmoothStreamContent` streaming into its last assistant row.
 *
 * For every requested conversation length it prints the frame-delta
 * distribution while streaming, the distribution over the seconds AFTER the
 * reply completed, and a requestAnimationFrame callback census measured ~2s
 * (and ~6s) after completion. A non-zero engine census long after completion
 * is an idle-spinning settle loop.
 *
 * Usage:
 *   node scripts/measure-long-transcript.mjs [--rows 20,100,300] [--json]
 *                                           [--cps 600] [--duration-ms 2000]
 *                                           [--src-root <dir>]
 *
 * `--src-root` builds and serves `<dir>/repro/perf-long-transcript.*` instead of
 * this repository's copy, so a pristine (or stashed) checkout of `src/` can be
 * measured side by side with the working tree. That directory must contain the
 * same `repro/` layout; `react`/`react-dom` still resolve from this repo.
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

const rowCounts = (() => {
  const raw = flagValue('--rows')
  if (raw === null) return [20, 100, 300]
  const parsed = raw
    .split(',')
    .map(part => Number(part.trim()))
    .filter(value => Number.isFinite(value) && value > 0)
  return parsed.length > 0 ? parsed : [20, 100, 300]
})()
const cps = numberFlag('--cps', 600)
const durationMs = numberFlag('--duration-ms', 2000)
/** Where `repro/` lives: this repo, or an alternate checkout for A/B runs. */
const sourceRoot = flagValue('--src-root') ?? root

/**
 * `--json` keeps stdout a single JSON document: every banner and progress line
 * moves to stderr so the output can be piped straight into a JSON parser.
 */
const log = line => { if (json) console.error(line); else console.log(line) }
const progress = text => {
  if (json) process.stderr.write(text)
  else process.stdout.write(text)
}

/* ------------------------------------------------------------------- build */

log('⚡ Building long-transcript performance harness bundle...')
const bundle = await build({
  entryPoints: [join(sourceRoot, 'repro', 'perf-long-transcript.tsx')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  outfile: join(sourceRoot, 'repro', 'perf-long-transcript.bundle.js'),
  loader: { '.css': 'local-css' },
  alias: {
    '@deepseek-ai/dsh-client-ui-primitives': join(sourceRoot, 'repro', 'shims', 'primitives.tsx'),
    '@deepseek-ai/dsh-client-runtime': join(sourceRoot, 'repro', 'shims', 'client-runtime.ts'),
    '@deepseek-ai/dsh-client-runtime/client': join(sourceRoot, 'repro', 'shims', 'client-runtime.ts'),
  },
  // An alternate source root has no node_modules of its own.
  nodePaths: [join(root, 'node_modules')],
  jsx: 'automatic',
  // The rAF census labels callbacks by function name, so identifier names must
  // survive the bundle step (no minification, names kept explicitly).
  keepNames: true,
  logLevel: 'silent',
  // Nothing is written to disk: the harness must not add build artifacts to the
  // repo, so both the JS and the CSS output stay in memory for the dev server.
  write: false,
})

const bundleFiles = new Map(bundle.outputFiles.map(file => [file.path, file.contents]))

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const path = url.pathname === '/' ? 'perf-long-transcript.html' : url.pathname.replace(/^\//, '')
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
const pageUrl = `http://127.0.0.1:${server.address().port}/perf-long-transcript.html`

/** Cross-platform Chromium discovery, in the order the repo's scripts use. */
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

/** Nearest-rank percentiles plus avg/max over a frame-delta array. */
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
    // Default vsync pacing: frame deltas are interpreted against the
    // compositor's own cadence (observed baseline in the table).
    args: ['--force-device-scale-factor=1'],
  })

  log(`🚀 ${executablePath}`)
  log(`🔬 ${pageUrl}`)
  log(`   source=${sourceRoot}`)
  log(`   rows=[${rowCounts.join(', ')}]  cps=${cps}  duration=${durationMs}ms`)
  log('='.repeat(96))

  for (const rows of rowCounts) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(`pageerror: ${String(error)}`))
    page.on('console', message => {
      if (message.type() !== 'error') return
      // The browser asks for /favicon.ico on every page; that 404 is not ours.
      const source = message.location()?.url ?? ''
      if (source.includes('favicon')) return
      pageErrors.push(`console: ${message.text()}${source === '' ? '' : ` @ ${source}`}`)
    })
    page.on('response', response => {
      if (response.status() < 400) return
      const failedUrl = response.url()
      if (failedUrl.endsWith('/favicon.ico')) return
      pageErrors.push(`http ${response.status()}: ${failedUrl}`)
    })

    progress(`▶ rows=${rows} mounting... `)
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded' })
    // Interval polling: the default 'raf' polling would add its own animation
    // frame callback and pollute the census this harness measures.
    await page.waitForFunction(() => typeof window.__perfMount === 'function', undefined, { polling: 100 })

    await page.evaluate(count => { window.__perfMount(count) }, rows)
    await page.evaluate(() => window.__perfWait('mount'))
    const mountStats = await page.evaluate(() => window.__perfStats())

    progress('streaming... ')
    await page.evaluate(options => { window.__perfStream(options) }, { cps, durationMs })
    // Mid-stream DOM probe: layer hints and flow padding only exist while the
    // engine is actually following, and they are what scales with row count.
    await page.waitForTimeout(Math.max(400, Math.round(durationMs / 2)))
    const streamStats = await page.evaluate(() => window.__perfStats())
    await page.evaluate(() => window.__perfWait('after'))
    const stats = await page.evaluate(() => window.__perfStats())
    await page.close()

    const result = {
      rows,
      dom: {
        mountedRows: mountStats.rows,
        flowChildren: stats.flowChildren,
        portScrollHeight: stats.portScrollHeight,
        portClientHeight: stats.portClientHeight,
        rowsWithTransform: stats.rowsWithTransform,
        rowsWithWillChange: stats.rowsWithWillChange,
        flowStyle: stats.flowStyle,
        statusPresent: stats.statusPresent,
        statusMarginTop: stats.statusMarginTop,
        statusMarginBottom: stats.statusMarginBottom,
        composerPresent: stats.composerPresent,
      },
      phase: stats.phase,
      producerComplete: stats.producerComplete,
      replyChars: stats.replyChars,
      displayChars: stats.displayChars,
      midStream: {
        active: streamStats.active,
        displayChars: streamStats.displayChars,
        rowsWithTransform: streamStats.rowsWithTransform,
        rowsWithWillChange: streamStats.rowsWithWillChange,
        flowStyle: streamStats.flowStyle,
        statusMarginTop: streamStats.statusMarginTop,
        portScrollHeight: streamStats.portScrollHeight,
      },
      baseline: summarize(stats.baselineFrames),
      stream: summarize(stats.streamFrames),
      after: summarize(stats.afterFrames),
      late: summarize(stats.lateFrames),
      rafPerSecondBefore: stats.rafPerSecondBefore,
      rafPerSecondAfter: stats.rafPerSecondAfter,
      rafPerSecondLate: stats.rafPerSecondLate,
      rafEnginePerSecondBefore: stats.rafEnginePerSecondBefore,
      rafEnginePerSecondAfter: stats.rafEnginePerSecondAfter,
      rafEnginePerSecondLate: stats.rafEnginePerSecondLate,
      rafAfterByOrigin: stats.rafAfter?.byOrigin ?? null,
      rafAfterByName: stats.rafAfter?.byName ?? null,
      rafLateByOrigin: stats.rafLate?.byOrigin ?? null,
      rafLateByName: stats.rafLate?.byName ?? null,
      rafAfterTimeline: stats.rafAfterTimeline ?? [],
      harnessErrors: [...stats.errors, ...pageErrors],
      windows: {
        afterWindowMs: stats.afterWindowMs,
        rafWindowStartMs: stats.rafWindowStartMs,
        lateWindowStartMs: stats.lateWindowStartMs,
        mountReady: stats.mountReady,
        afterReady: stats.afterReady,
      },
    }
    results.push(result)
    log(`done (stream ${result.stream.count} frames, after ${result.after.count} frames)`)
  }
} catch (error) {
  failure = error
} finally {
  if (browser !== null) await browser.close().catch(() => {})
  server.close()
}

if (failure !== null) {
  console.error('\n❌ HARNESS FAILURE:', failure)
  process.exitCode = 1
} else if (json) {
  console.log(JSON.stringify({ sourceRoot, cps, durationMs, results }, null, 2))
} else {
  console.log('='.repeat(96))
  console.log('📊 FRAME DELTAS (ms). Baseline = idle, freshly mounted. After = post-completion window.')
  console.table(results.map(result => ({
    Rows: result.rows,
    'Stream avg': round(result.stream.avg),
    'Stream p95': round(result.stream.p95),
    'Stream max': round(result.stream.max),
    'Stream >33ms': result.stream.long33,
    'After avg': round(result.after.avg),
    'After p95': round(result.after.p95),
    'After max': round(result.after.max),
    'After >33ms': result.after.long33,
    'Baseline avg': round(result.baseline.avg),
    'Late avg': round(result.late.avg),
    'raf/s after': result.rafPerSecondAfter,
    'engine raf/s after': result.rafEnginePerSecondAfter,
  })))

  console.log('📈 requestAnimationFrame census (callbacks executed per 1s window)')
  console.table(results.map(result => ({
    Rows: result.rows,
    'baseline total': result.rafPerSecondBefore,
    'baseline engine': result.rafEnginePerSecondBefore,
    'after total': result.rafPerSecondAfter,
    'after engine': result.rafEnginePerSecondAfter,
    'late total': result.rafPerSecondLate,
    'late engine': result.rafEnginePerSecondLate,
    'after callbacks': JSON.stringify(result.rafAfterByName ?? {}),
    'late callbacks': JSON.stringify(result.rafLateByName ?? {}),
  })))

  console.log('⏱️ engine rAF callbacks per second after completion (0s..7s), then the names seen')
  console.table(results.map(result => ({
    Rows: result.rows,
    'engine/s 0s..7s': result.rafAfterTimeline.map(entry => entry.engine).join('/'),
    'settleFrame/s': result.rafAfterTimeline
      .map(entry => entry.byName.settleFrame ?? 0)
      .join('/'),
    'glide frame/s': result.rafAfterTimeline
      .map(entry => entry.byName.frame ?? 0)
      .join('/'),
    'reveal tick/s': result.rafAfterTimeline
      .map(entry => entry.byName.tick ?? 0)
      .join('/'),
    'names (window with most callbacks)': JSON.stringify(
      [...result.rafAfterTimeline].sort((a, b) => b.engine - a.engine)[0]?.byName ?? {},
    ),
  })))

  console.log('🧱 DOM diagnostics (after-window | mid-stream)')
  console.table(results.map(result => ({
    Rows: result.rows,
    'flow children': result.dom.flowChildren,
    'scrollHeight': result.dom.portScrollHeight,
    'clientHeight': result.dom.portClientHeight,
    'rows w/ transform (stream)': result.midStream.rowsWithTransform,
    'rows w/ will-change (stream)': result.midStream.rowsWithWillChange,
    'rows w/ transform (settled)': result.dom.rowsWithTransform,
    'flow min-height': result.dom.flowStyle.minHeight || result.midStream.flowStyle.minHeight,
    'flow padding-bottom': result.dom.flowStyle.paddingBottom || result.midStream.flowStyle.paddingBottom,
    'status margin-top': result.dom.statusMarginTop || result.midStream.statusMarginTop,
    'status margin-bottom': result.dom.statusMarginBottom,
    'composer seat': result.dom.composerPresent ? 'yes' : 'no',
  })))

  const errors = results.flatMap(result => result.harnessErrors)
  if (errors.length > 0) {
    console.log('⚠️ page errors captured:')
    for (const error of errors.slice(0, 10)) console.log(`   ${error}`)
  }

  console.log('='.repeat(96))
  console.log('Interpretation: a nonzero "engine raf/s" at the LATE window (6s-7s after the reply')
  console.log('completed, long past the 240ms quiet window and the 1.5s runway retire) means a')
  console.log('self-rescheduling settle loop is still running; check the callback names above.')
  console.log('Frame deltas are vsync-paced: compare against the baseline avg, not against 16.7ms.')
}