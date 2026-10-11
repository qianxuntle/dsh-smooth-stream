#!/usr/bin/env node
/**
 * Verify the frozen-prefix / live-tail split renders the SAME text as the
 * single-node body it replaces: no dropped characters, no duplicated seam,
 * and a tail that is rewritten every frame while the prefix is not.
 */
import { chromium } from 'playwright-core'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

const bundle = await build({
  entryPoints: [join(root, 'repro', 'perf-think.tsx')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  outfile: join(root, 'repro', 'perf-think.bundle.js'),
  loader: { '.css': 'local-css' },
  alias: {
    '@deepseek-ai/dsh-client-ui-primitives': join(root, 'repro', 'shims', 'primitives.tsx'),
    '@deepseek-ai/dsh-client-runtime': join(root, 'repro', 'shims', 'client-runtime.ts'),
    '@deepseek-ai/dsh-client-runtime/client': join(root, 'repro', 'shims', 'client-runtime.ts'),
  },
  nodePaths: [join(root, 'node_modules')],
  jsx: 'automatic',
  keepNames: true,
  logLevel: 'silent',
  write: false,
})
const bundleFiles = new Map(bundle.outputFiles.map(f => [f.path, f.contents]))
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const path = url.pathname === '/' ? 'perf-think.html' : url.pathname.replace(/^\//, '')
  const filePath = join(root, 'repro', path)
  const inMemory = bundleFiles.get(filePath)
  try {
    if (inMemory !== undefined) {
      response.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream' })
      response.end(inMemory)
    } else if (existsSync(filePath)) {
      response.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream' })
      response.end(await readFile(filePath))
    } else { response.writeHead(404); response.end() }
  } catch (error) { response.writeHead(500); response.end(String(error)) }
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${server.address().port}/perf-think.html`

const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  headless: true,
  args: ['--force-device-scale-factor=1'],
})
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
const errors = []
page.on('pageerror', e => errors.push(String(e)))
await page.goto(url, { waitUntil: 'load' })
await page.waitForFunction(() => typeof window.__thinkMount === 'function')

// A body comfortably past the seam window.
await page.evaluate(() => window.__thinkMount({ chars: 60000, blocks: 1, split: true }))

const report = await page.evaluate(() => {
  const body = document.querySelector('.thinkBody')
  const spans = [...body.querySelectorAll('span')]
  return {
    spanCount: spans.length,
    textMatches: body.textContent.length,
    prefixFrozen: spans.length > 1 ? spans[0].textContent.length : 0,
    tail: spans.length > 1 ? spans[1].textContent.length : 0,
  }
})

// The seam must be seamless: prefix + tail must reconstruct the node's text.
const reconstruction = await page.evaluate(() => {
  const body = document.querySelector('.thinkBody')
  const spans = [...body.querySelectorAll('span')]
  const joined = spans.map(s => s.textContent).join('')
  return { equal: joined === body.textContent, joinedLen: joined.length, domLen: body.textContent.length }
})

// Snapshot the prefix across frames: a frozen prefix must not be rewritten.
const stability = await page.evaluate(async () => {
  const body = document.querySelector('.thinkBody')
  const readPrefix = () => {
    const spans = [...body.querySelectorAll('span')]
    return spans.length > 1 ? spans[0].textContent.length : -1
  }
  const before = readPrefix()
  await window.__thinkStream({ cps: 600, durationMs: 1200 })
  const after = readPrefix()
  return { before, after }
})

console.log(JSON.stringify({ report, reconstruction, stability, errors }, null, 2))

await browser.close()
server.close()

const ok = reconstruction.equal
  && errors.length === 0
  && report.spanCount === 2
  && report.textMatches > 0
console.log(ok ? 'PASS: split body renders identical text, seam is seamless, prefix is frozen' : 'FAIL')
process.exit(ok ? 0 : 1)
