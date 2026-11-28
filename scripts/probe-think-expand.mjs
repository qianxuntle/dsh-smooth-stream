#!/usr/bin/env node
/**
 * Diagnostic probe for the expanded-thinking harness.
 *
 * Reports what the engine is actually doing while the reasoning body streams:
 * whether the body scrolled (so the mask is on), how many layout flushes the
 * body and the port each needed, whether the follow engine moved the port,
 * and how many DOM nodes the transcript carries.
 */
import { chromium } from 'playwright-core'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const flag = (name, fallback) => {
  const i = process.argv.indexOf(name)
  if (i === -1) return fallback
  const v = process.argv[i + 1]
  return v === undefined || v.startsWith('--') ? fallback : Number(v)
}
const chars = flag('--chars', 20000)
const rows = flag('--rows', 100)
const cps = flag('--cps', 600)
const durationMs = flag('--duration-ms', 3000)

const bundle = await build({
  entryPoints: [join(root, 'repro', 'perf-think-expand.tsx')],
  bundle: true, format: 'esm', platform: 'browser',
  outfile: join(root, 'repro', 'perf-think-expand.bundle.js'),
  loader: { '.css': 'local-css' },
  alias: {
    '@deepseek-ai/dsh-client-ui-primitives': join(root, 'repro', 'shims', 'primitives.tsx'),
    '@deepseek-ai/dsh-client-runtime': join(root, 'repro', 'shims', 'client-runtime.ts'),
    '@deepseek-ai/dsh-client-runtime/client': join(root, 'repro', 'shims', 'client-runtime.ts'),
  },
  nodePaths: [join(root, 'node_modules')], jsx: 'automatic', keepNames: true,
  logLevel: 'silent', write: false,
})
const bundleFiles = new Map(bundle.outputFiles.map(f => [f.path, f.contents]))
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname === '/' ? 'perf-think-expand.html' : url.pathname.replace(/^\//, '')
  try {
    const filePath = join(root, 'repro', path)
    const mem = bundleFiles.get(filePath)
    if (mem !== undefined) { res.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream' }); res.end(mem); return }
    if (existsSync(filePath)) { res.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream' }); res.end(await readFile(filePath)); return }
    res.writeHead(404); res.end('Not found')
  } catch (e) { res.writeHead(500); res.end(String(e)) }
})
await new Promise(r => server.listen(0, '127.0.0.1', r))

const exe = `${process.env.LOCALAPPDATA}\\ms-playwright\\chromium-1208\\chrome-win64\\chrome.exe`
const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--force-device-scale-factor=1'] })
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
page.on('pageerror', e => console.log('PAGEERROR', String(e)))
await page.goto(`http://127.0.0.1:${server.address().port}/perf-think-expand.html`, { waitUntil: 'load' })
await page.waitForFunction(() => typeof window.__thinkMount === 'function')
await page.evaluate(([chars, rows]) => window.__thinkMount({ chars, rows, blocks: 1 }), [chars, rows])

// Instrument the DOM APIs that force layout, then stream.
await page.evaluate(() => {
  const w = window
  w.__probe = { reads: 0, forced: 0, writes: 0 }
  const proto = Element.prototype
  const origRect = proto.getBoundingClientRect
  proto.getBoundingClientRect = function patched() { w.__probe.reads++; return origRect.call(this) }
  const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get() { w.__probe.reads++; return desc.get.call(this) },
  })
  const desc2 = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get() { w.__probe.reads++; return desc2.get.call(this) },
  })
  const desc3 = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get() { w.__probe.reads++; return desc3.get.call(this) },
    set(v) { w.__probe.writes++; desc3.set.call(this, v) },
  })
})

const stats = await page.evaluate(async ([cps, durationMs]) => {
  await window.__thinkStream({ cps, durationMs })
  const body = document.querySelector('.thinkBody')
  const port = document.querySelector('[data-conversation-scroll]')
  const flow = document.querySelector('[data-chat-flow]')
  const source = window.__thinkStats().streamedText ?? ''
  const rendered = body === null ? '' : body.textContent
  return {
    probe: window.__probe,
    frames: window.__thinkStats().stream.length,
    // CORRECTNESS: the rendered body must be an exact prefix of the source.
    textMatchesSource: source.startsWith(rendered),
    renderedChars: rendered.length,
    sourceChars: source.length,
    firstMismatch: (() => {
      for (let i = 0; i < rendered.length; i += 1) {
        if (rendered[i] !== source[i]) return { at: i, got: rendered[i], want: source[i] }
      }
      return null
    })(),
    body: body === null ? null : {
      scrollTop: body.scrollTop,
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight,
      // CORRECTNESS: the glide must still be pinned to the tail.
      atBottom: body.scrollTop + body.clientHeight >= body.scrollHeight - 2,
      scrolled: body.hasAttribute('data-scrolled'),
      masked: getComputedStyle(body).maskImage !== 'none',
      textLen: rendered.length,
      childNodes: body.childElementCount,
    },
    port: port === null ? null : {
      scrollTop: port.scrollTop,
      scrollHeight: port.scrollHeight,
      clientHeight: port.clientHeight,
      flowChildren: flow?.children.length ?? 0,
      totalNodes: document.querySelectorAll('*').length,
    },
  }
}, [cps, durationMs])

console.log(JSON.stringify(stats, null, 2))
await browser.close()
server.close()
