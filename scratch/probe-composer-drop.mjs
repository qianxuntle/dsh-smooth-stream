#!/usr/bin/env node
/**
 * Does the custom caret stay glued to the composer while it drops to the bottom
 * of a new conversation?
 *
 * The caret is a `position: fixed` overlay, so it only moves when something tells
 * it to. The composer's drop is a pure transform with no input, selection or
 * scroll event, so the caret can be left standing where the composer used to be.
 * Reports the caret's rendered position against the position its own textarea
 * implies, every frame of the drop.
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
if (!chrome) throw new Error('Chrome or Edge is required for the caret probe')

await build({
  stdin: {
    contents: `
import { installSmoothInputCursor } from ${JSON.stringify(join(root, 'src/client/smoothInputCursor.ts'))}
import { installSmoothMessageSend } from ${JSON.stringify(join(root, 'src/client/smoothMessageSend.ts'))}

const flow = document.querySelector('[data-chat-flow]')
const input = document.querySelector('[data-composer-input]')
installSmoothInputCursor()
installSmoothMessageSend()

function addUser(text, kind) {
  const row = document.createElement('div')
  row.className = 'row'
  if (kind === 'echo') row.setAttribute('data-submission-echo', '')
  else row.setAttribute('data-chat-flow-kind', 'user')
  const seat = document.createElement('div')
  seat.setAttribute('data-slot', 'conversation.chat.node')
  const userRow = document.createElement('div')
  userRow.className = 'host_userRow'
  const bubble = document.createElement('div')
  bubble.className = 'host_bubble'
  bubble.textContent = text
  userRow.append(bubble)
  seat.append(userRow)
  row.append(seat)
  flow.append(row)
  return row
}

window.__probe = {
  ready: true,
  send(text) {
    addUser(text, 'echo')
    document.body.classList.remove('empty-chat')
    input.value = ''
  },
}
// Enter keeps focus in the composer, which is how a message is actually sent.
input.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey) return
  window.__probe.send(input.value)
})
`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'browser', target: 'chrome120',
  outfile: join(root, 'scratch/composer-drop.bundle.js'), logLevel: 'warning',
})
const mime = { '.html': 'text/html', '.js': 'text/javascript' }
const server = createServer((request, response) => {
  let body
  let type
  try {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    const file = pathname === '/' ? 'composer-drop.html' : pathname.slice(1)
    body = readFileSync(join(root, 'scratch', file))
    type = mime[extname(file)] ?? 'application/octet-stream'
  } catch { response.writeHead(404); response.end(); return }
  response.writeHead(200, { 'content-type': type })
  response.end(body)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const browser = await chromium.launch({ executablePath: chrome, headless: true })
const page = await browser.newPage({ viewport: { width: 846, height: 700 } })
page.on('pageerror', error => console.error('pageerror', String(error)))

try {
  await page.goto(`http://127.0.0.1:${server.address().port}/composer-drop.html`)
  await page.waitForFunction(() => window.__probe?.ready)
  await page.locator('[data-composer-input]').click()
  await page.waitForSelector('.dsh-gcursor:not(.dsh-hidden)')
  await page.keyboard.press('Enter')

  const samples = await page.evaluate(() => {
    const card = document.querySelector('[data-composer-card]')
    const input = document.querySelector('[data-composer-input]')
    const caret = document.querySelector('.dsh-gcursor')
    const rows = []
    // The caret's offset inside its composer is fixed while the composer only
    // moves, so a caret that tracks keeps a constant gap to the card. Reporting
    // the spread of that gap is independent of when the first frame lands.
    const tick = () => {
      if (card !== null && caret !== null) {
        const cardBox = card.getBoundingClientRect()
        const caretBox = caret.getBoundingClientRect()
        rows.push({
          t: Math.round(performance.now()),
          cardTop: cardBox.top,
          caretTop: caretBox.top,
          gap: caretBox.top - cardBox.top,
          hidden: caret.classList.contains('dsh-hidden'),
        })
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    return new Promise(resolve => setTimeout(() => resolve(rows), 1200))
  })

  // Drop the frames before the caret has been placed and the ones after the drop
  // has settled: what matters is the spread while the composer is in flight.
  const moving = samples.filter(sample => !sample.hidden && sample.t > 240 && sample.t < 560)
  const gaps = moving.map(sample => sample.gap)
  const spread = gaps.length > 0 ? Math.max(...gaps) - Math.min(...gaps) : NaN
  console.log('   t | cardTop | caretTop |  gap')
  for (const sample of moving) {
    console.log(`${String(sample.t).padStart(5)} | ${sample.cardTop.toFixed(1).padStart(7)} |`
      + ` ${sample.caretTop.toFixed(1).padStart(8)} | ${sample.gap.toFixed(2).padStart(6)}`)
  }
  console.log(`\nframes=${samples.length}  in-flight gap spread=${spread.toFixed(1)}px`
    + `  (0 = the caret never lost the composer)  hidden=${samples.some(s => s.hidden)}`)
  if (Number.isNaN(spread) || spread > 4) process.exitCode = 1
} finally {
  await browser.close()
  server.close()
}