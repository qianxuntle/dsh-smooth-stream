// One-off: confirm the think body expands with its content (no 300px cap).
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
  bundle: true, format: 'esm', platform: 'browser',
  outfile: join(root, 'repro', 'perf-think.bundle.js'),
  loader: { '.css': 'local-css' },
  alias: {
    '@deepseek-ai/dsh-client-ui-primitives': join(root, 'repro', 'shims', 'primitives.tsx'),
    '@deepseek-ai/dsh-client-runtime': join(root, 'repro', 'shims', 'client-runtime.ts'),
    '@deepseek-ai/dsh-client-runtime/client': join(root, 'repro', 'shims', 'client-runtime.ts'),
  },
  nodePaths: [join(root, 'node_modules')],
  jsx: 'automatic', keepNames: true, logLevel: 'silent', write: false,
})
const files = new Map(bundle.outputFiles.map(f => [f.path, f.contents]))
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const server = createServer(async (req, res) => {
  const p = new URL(req.url ?? '/', 'http://x').pathname
  const fp = join(root, 'repro', p === '/' ? 'perf-think.html' : p.slice(1))
  const mem = files.get(fp)
  try {
    if (mem) { res.writeHead(200, { 'Content-Type': MIME[extname(fp)] ?? 'text/plain' }); res.end(mem) }
    else if (existsSync(fp)) { res.writeHead(200, { 'Content-Type': MIME[extname(fp)] ?? 'text/plain' }); res.end(await readFile(fp)) }
    else { res.writeHead(404); res.end() }
  } catch (e) { res.writeHead(500); res.end(String(e)) }
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${server.address().port}/perf-think.html`
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN, headless: true })
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
await page.goto(url, { waitUntil: 'load' })
await page.waitForFunction(() => typeof window.__thinkMount === 'function')

const rows = []
for (const chars of [2000, 20000, 80000, 200000]) {
  await page.evaluate(c => window.__thinkMount({ chars: c, blocks: 1 }), chars)
  const r = await page.evaluate(() => {
    const el = document.querySelector('.thinkBody')
    const cs = getComputedStyle(el)
    return {
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      maxHeight: cs.maxHeight,
      scrollable: el.scrollHeight > el.clientHeight + 1,
      textLen: el.textContent.length,
    }
  })
  rows.push({ chars, ...r })
}
console.table(rows)
await browser.close(); server.close()

// A capped box would pin clientHeight at the cap regardless of content.
const uncapped = rows.every(r => r.maxHeight === 'none' && r.clientHeight >= r.scrollHeight - 1)
console.log(uncapped
  ? 'PASS: think body is fully expanded — no max-height, height tracks content'
  : 'FAIL: body is still capped')
process.exit(uncapped ? 0 : 1)
