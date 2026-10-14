#!/usr/bin/env node
/**
 * CPU-profile the long-transcript harness while it streams, so the per-frame
 * cost of a long conversation can be attributed to functions instead of guessed.
 *
 * Usage: node scratch/profile-long-stream.mjs [rows] [streamMs]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const rows = Number(process.argv[2] ?? 1200)
const streamMs = Number(process.argv[3] ?? 2500)
const chrome = [process.env.CHROME_BIN, process.env.DSH_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(path => path && existsSync(path))
if (!chrome) throw new Error('Chrome or Edge is required')

const bundle = await build({
  entryPoints: [join(root, 'repro/perf-long-transcript.tsx')],
  bundle: true, format: 'esm', platform: 'browser', loader: { '.css': 'local-css' },
  alias: {
    '@deepseek-ai/dsh-client-ui-primitives': join(root, 'repro/shims/primitives.tsx'),
    '@deepseek-ai/dsh-client-runtime': join(root, 'repro/shims/client-runtime.ts'),
    '@deepseek-ai/dsh-client-runtime/client': join(root, 'repro/shims/client-runtime.ts'),
  },
  nodePaths: [join(root, 'node_modules')], jsx: 'automatic', keepNames: true,
  logLevel: 'silent', write: false,
  outfile: join(root, 'repro/perf-long-transcript.bundle.js'),
})
const files = new Map(bundle.outputFiles.map(file => [file.path, file.contents]))
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const path = url.pathname === '/' ? 'perf-long-transcript.html' : url.pathname.replace(/^\//, '')
  const filePath = join(root, 'repro', path)
  const inMemory = files.get(filePath)
  const body = inMemory ?? await readFile(filePath).catch(() => null)
  if (body === null) { response.writeHead(404); response.end(); return }
  response.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream' })
  response.end(body)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))

const browser = await chromium.launch({ executablePath: chrome, headless: true,
  args: ['--force-device-scale-factor=1'] })
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
const errors = []
page.on('pageerror', error => errors.push(String(error).slice(0, 200)))
try {
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => typeof window.__perfMount === 'function', undefined, { polling: 100 })
  await page.evaluate(count => window.__perfMount(count), rows)
  await page.evaluate(() => window.__perfWait('mount'))
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Profiler.enable')
  await cdp.send('Profiler.setSamplingInterval', { interval: 200 })
  await cdp.send('Profiler.start')
  await page.evaluate(() => window.__perfStream({ cps: 600, durationMs: 2000 }))
  await page.waitForTimeout(streamMs)
  const { profile } = await cdp.send('Profiler.stop')
  await page.evaluate(() => window.__perfWait('after'))
  const stats = await page.evaluate(() => window.__perfStats())

  const byId = new Map(profile.nodes.map(node => [node.id, node]))
  const selfMs = new Map()
  const interval = (profile.endTime - profile.startTime) / 1000 / Math.max(1, profile.samples?.length ?? 1)
  for (const sample of profile.samples ?? []) {
    const node = byId.get(sample)
    if (node === undefined) continue
    const frame = node.callFrame
    const name = `${frame.functionName || '(anonymous)'} @ ${String(frame.url).split('/').pop()}:${frame.lineNumber + 1}`
    selfMs.set(name, (selfMs.get(name) ?? 0) + interval)
  }
  const totalMs = (profile.endTime - profile.startTime) / 1000
  const top = [...selfMs].sort((a, b) => b[1] - a[1]).slice(0, 25)
    .map(([name, ms]) => ({ name, ms: Math.round(ms * 10) / 10, percent: Math.round(ms / totalMs * 1000) / 10 }))
  const frameStats = stats.streamFrames ?? []
  const summary = {
    rows, streamMs, profileMs: Math.round(totalMs),
    frames: frameStats.length,
    frameAvgMs: frameStats.length === 0 ? null
      : Math.round(frameStats.reduce((sum, value) => sum + value, 0) / frameStats.length * 100) / 100,
    top, errors,
  }
  mkdirSync(join(root, 'repro/artifacts'), { recursive: true })
  writeFileSync(join(root, `repro/artifacts/profile-long-stream-${rows}.json`), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary, null, 2))
} finally {
  await page.close().catch(() => {})
  await browser.close().catch(() => {})
  server.close()
}
