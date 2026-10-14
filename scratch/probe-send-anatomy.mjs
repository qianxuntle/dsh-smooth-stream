#!/usr/bin/env node
/**
 * Measure the geometry of a REAL isolated DSH send of a very long message.
 *
 * Answers: which box changes width during the send flight, and does the capsule
 * ever paint narrower than the bubble it is landing in?
 *
 * Usage: node scratch/probe-long-send.mjs [chars] [--screencast] [--history N]
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const require = createRequire('C:/Users/scyh/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/package.json')
const yaml = require('js-yaml')
const desktopProfile = 'C:/Users/scyh/.dsh/profiles/desktop'
const electron = 'D:/appinstall/deepseekharness/DeepSeek Harness.exe'
const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(path => existsSync(path))
if (!chrome) throw new Error('Chrome or Edge is required')

const args = process.argv.slice(2)
const chars = Number(args.find(argument => /^\d+$/.test(argument)) ?? 800)
const screencast = args.includes('--screencast')
const historyIndex = args.indexOf('--history')
const historySends = historyIndex === -1 ? 0 : Number(args[historyIndex + 1] ?? 0)
const suffixIndex = args.indexOf('--suffix')
const suffix = suffixIndex === -1 ? '' : `-${args[suffixIndex + 1]}`
const tag = `anatomy-${chars}${historySends > 0 ? `-h${historySends}` : ''}${suffix}`
const artifacts = join(root, 'repro/artifacts')
mkdirSync(artifacts, { recursive: true })

const home = mkdtempSync(join(tmpdir(), 'dsh-long-send-'))
const profile = join(home, 'profiles/desktop')
mkdirSync(profile, { recursive: true })
copyFileSync(join(desktopProfile, 'package.json'), join(profile, 'package.json'))
copyFileSync(join(desktopProfile, 'cordis.yml'), join(profile, 'cordis.yml'))
symlinkSync(join(desktopProfile, 'node_modules'), join(profile, 'node_modules'), 'junction')
const patches = yaml.load(readFileSync(join(desktopProfile, 'cordis.patch.yml'), 'utf8'))
const model = patches.find(entry => entry.id === 'agent-default-model')
const llm = patches.find(entry => entry.id === 'llm-pi-ai')
if (!model || !llm) throw new Error('desktop model patch entries are missing')
model.config = { provider: 'dsh-mock', model: 'mock-stream' }
llm.config = { providers: { 'dsh-mock': {
  apiKeyEnv: 'DSH_MOCK_KEY', api: 'openai-completions',
  baseURL: 'http://127.0.0.1:49731/v1',
  models: [{ id: 'mock-stream', name: 'mock-stream' }],
} } }
writeFileSync(join(profile, 'cordis.patch.yml'), yaml.dump(patches))

const hostScript = join(home, 'host.mjs')
writeFileSync(hostScript, `
import { pathToFileURL } from 'node:url'
const anchor = 'D:/appinstall/deepseekharness/resources/app.asar/dsh'
const { runProfile } = await import(pathToFileURL(anchor + '/node_modules/@deepseek-ai/dsh/lib/profile-boot.js').href)
const { loadProfileDirectory, loadLayeredEnv } = await import(pathToFileURL(anchor + '/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js').href)
const dir = process.env.DSH_HOME + '/profiles/desktop'
const installAnchor = anchor + '/node_modules/@deepseek-ai/dsh/package.json'
const profile = loadProfileDirectory('dsh', dir, installAnchor)
const { ctx, shutdown } = await runProfile({ environment: loadLayeredEnv('dsh'), profile: 'desktop', resolvedProfile: { profile, installAnchor }, patchFiles: [], args: ['--no-open', '--port', '19391'] })
process.send?.({ type: 'ready', url: ctx.connection.authenticatedUrl('http://127.0.0.1:' + ctx.webServer.port) })
process.on('message', msg => { if (msg?.type === 'stop') void shutdown.shutdown(0).then(() => process.exit(0)) })
`)

const mock = spawn(process.execPath, [join(root, 'scripts/mock-llm-server.mjs')], {
  cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  env: { ...process.env, DSH_MOCK_QUICK_REQUESTS: String(historySends), DSH_MOCK_QUICK_REPEAT: '1' },
})
let host
let browser
let context
try {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try { if ((await fetch('http://127.0.0.1:49731/v1/models')).ok) break } catch {}
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home,
    DSH_CLIENT_VERSION: '0.2.0-rc.2', DSH_TELEMETRY_DISABLED: '1', DSH_MOCK_KEY: 'mock' }
  host = spawn(electron, [hostScript], { cwd: root, env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true })
  let log = ''
  for (const stream of [host.stdout, host.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-6000) })
  const url = await new Promise((ready, reject) => {
    const timer = setTimeout(() => reject(new Error('isolated DSH host timed out')), 65000)
    host.on('message', message => {
      if (message?.type !== 'ready') return
      clearTimeout(timer)
      ready(message.url)
    })
    host.once('exit', code => { clearTimeout(timer); reject(new Error(`isolated DSH exited (${code}): ${log.slice(-1200)}`)) })
  })
  browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ['--force-device-scale-factor=1'] })
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(String(error).slice(0, 300)))
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
  const continueButton = page.getByRole('button', { name: '继续' })
  await continueButton.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  if (await continueButton.isVisible().catch(() => false)) await continueButton.click()
  const composer = page.locator('[data-composer-input]')
  await composer.waitFor({ state: 'visible', timeout: 25000 })
  await page.waitForFunction(() => document.querySelector('[data-composer-input]')?.getAttribute('contenteditable') === 'true',
    null, { timeout: 12000 }).catch(() => {})
  const waitForIdle = async () => {
    await page.waitForFunction(() => {
      const flow = document.querySelector('[data-chat-flow]')
      if (!flow) return true
      const text = flow.textContent ?? ''
      const state = window.__idleState ?? (window.__idleState = { text: '', stableAt: performance.now() })
      if (state.text !== text) { state.text = text; state.stableAt = performance.now(); return false }
      return performance.now() - state.stableAt > 900
    }, null, { timeout: 90000, polling: 250 })
  }
  for (let index = 0; index < historySends; index += 1) {
    await composer.fill(`历史消息 ${index + 1}`)
    await composer.press('Enter')
    await page.waitForTimeout(1200)
    await waitForIdle()
  }
  if (historySends > 0) {
    await page.evaluate(() => {
      const port = document.querySelector('[data-conversation-scroll]')
      if (port) port.scrollTop = port.scrollHeight
    })
    await page.waitForTimeout(200)
  }

  const message = '这是一条用于验证发送动画宽度行为的超长消息。'.repeat(Math.ceil(chars / 23))
  await page.evaluate(() => {
    window.__longSend = []
    window.__longTasks = []
    // Attribute the send-commit stall: the wrap plan measures line counts by
    // walking a ruler's client rects, which is the only layout-heavy work the
    // plugin does on the send path.
    window.__cost = { rectsCalls: 0, rectsMs: 0, gbcrCalls: 0, gbcrMs: 0, since: performance.now() }
    const originalRects = Range.prototype.getClientRects
    Range.prototype.getClientRects = function (...args) {
      const started = performance.now()
      const result = originalRects.apply(this, args)
      window.__cost.rectsCalls += 1
      window.__cost.rectsMs += performance.now() - started
      return result
    }
    const originalRect = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function (...args) {
      const started = performance.now()
      const result = originalRect.apply(this, args)
      window.__cost.gbcrCalls += 1
      window.__cost.gbcrMs += performance.now() - started
      return result
    }
    try {
      new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          window.__longTasks.push({ start: entry.startTime, duration: entry.duration })
        }
      }).observe({ entryTypes: ['longtask'] })
    } catch {}
    const box = element => {
      if (!element) return null
      const rect = element.getBoundingClientRect()
      const paint = getComputedStyle(element)
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
        width: rect.width, height: rect.height,
        cssWidth: paint.width, cssMaxWidth: paint.maxWidth, cssMinWidth: paint.minWidth,
        opacity: paint.opacity, visibility: paint.visibility,
        whiteSpace: paint.whiteSpace, display: paint.display }
    }
    const describe = element => {
      const base = box(element)
      return base === null ? null : { tag: element.tagName,
        cls: String(element.className).slice(0, 90),
        inlineWidth: element.style.width === '' ? null : element.style.width,
        textLength: (element.textContent ?? '').length, ...base }
    }
    const tick = () => {
      const ghost = document.querySelector('[data-smooth-funnel-visual]')
      const label = document.querySelector('[data-smooth-funnel-text]')
      const rows = [...document.querySelectorAll('[data-submission-echo], [data-chat-flow-kind="user"], [data-chat-flow-kind="steering"], [data-pending-steering]')]
      window.__longSend.push({
        t: performance.now(),
        ghost: ghost === null ? null : { style: { width: ghost.style.width, height: ghost.style.height,
          left: ghost.style.left, top: ghost.style.top }, ...box(ghost) },
        ghostCount: document.querySelectorAll('[data-smooth-funnel-visual]').length,
        label: label === null ? null : { inlineWidth: label.style.width, ...box(label) },
        // Every box in the document whose class looks like a message bubble:
        // the capsule carries the bubble's own class, so this catches the real
        // bubble, the echo bubble and the capsule in one place.
        bubbles: [...document.querySelectorAll('div[class*="bubble"]')].map(describe),
        funnels: [...document.querySelectorAll('[data-smooth-funnel-label], [data-smooth-funnel-text]')].map(describe),
        composer: box(document.querySelector('[data-composer-card]')),
        flow: box(document.querySelector('[data-chat-flow]')),
        port: box(document.querySelector('[data-conversation-scroll]')),
        inputLength: document.querySelector('[data-composer-input]')?.textContent?.length ?? null,
        rows: rows.map(row => ({
          kind: row.hasAttribute('data-submission-echo') ? 'echo' : 'user',
          ...box(row),
          children: [...row.children].map(describe),
        })),
      })
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  await composer.fill(message)
  await page.waitForTimeout(400)
  await waitForIdle()
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(artifacts, `long-send-before-${tag}.png`) })
  let cdp
  const captured = []
  if (screencast) {
    cdp = await context.newCDPSession(page)
    cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
      captured.push({ jpeg: Buffer.from(data, 'base64'), timestamp: metadata.timestamp })
      void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    })
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, everyNthFrame: 1,
      maxWidth: 960, maxHeight: 675 })
    await page.waitForTimeout(250)
  }
  const sentAt = await page.evaluate(() => {
    window.__cost = { rectsCalls: 0, rectsMs: 0, gbcrCalls: 0, gbcrMs: 0, since: performance.now() }
    return performance.now()
  })
  await composer.press('Enter')
  await page.waitForTimeout(140)
  await page.screenshot({ path: join(artifacts, `long-send-140ms-${tag}.png`) })
  await page.waitForTimeout(160)
  await page.screenshot({ path: join(artifacts, `long-send-300ms-${tag}.png`) })
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(artifacts, `long-send-500ms-${tag}.png`) })
  await page.waitForTimeout(1800)
  if (cdp) await cdp.send('Page.stopScreencast')
  await page.screenshot({ path: join(artifacts, `long-send-after-${tag}.png`) })
  const samples = await page.evaluate(() => window.__longSend)
  const longTasks = await page.evaluate(() => window.__longTasks)
  const cost = await page.evaluate(() => window.__cost)
  if (captured.length > 0) {
    const dir = join(artifacts, `long-send-frames-${tag}`)
    mkdirSync(dir, { recursive: true })
    captured.forEach((frame, index) =>
      writeFileSync(join(dir, `frame-${String(index).padStart(4, '0')}.jpg`), frame.jpeg))
  }
  const after = samples.filter(sample => sample.t >= sentAt + 900)
  const settledRow = after.at(-1)?.rows.at(-1) ?? null
  const settledBubble = (settledRow?.children ?? []).find(child =>
    child !== null && /bubble/.test(child.cls)) ?? null
  const summary = {
    chars, messageLength: message.length, historySends, sampledFrames: samples.length,
    settledRow: settledRow === null ? null : { kind: settledRow.kind, width: settledRow.width,
      left: settledRow.left, right: settledRow.right, top: settledRow.top, height: settledRow.height },
    settledBubble,
    composer: samples.filter(sample => sample.t <= sentAt).at(-1)?.composer ?? null,
    flow: samples.at(-1)?.flow ?? null,
    port: samples.at(-1)?.port ?? null,
    frameGaps: (() => {
      const gaps = samples.slice(1).map((sample, index) => sample.t - samples[index].t)
        .sort((a, b) => a - b)
      return { median: Math.round(gaps[Math.floor(gaps.length / 2)] ?? 0),
        p95: Math.round(gaps[Math.floor(gaps.length * 0.95)] ?? 0), max: Math.round(gaps.at(-1) ?? 0) }
    })(),
    longTasks: longTasks.map(task => ({ start: Math.round(task.start - sentAt), duration: Math.round(task.duration) })),
    cost: { windowMs: Math.round(cost.since - sentAt), rectsCalls: cost.rectsCalls,
      rectsMs: Math.round(cost.rectsMs), gbcrCalls: cost.gbcrCalls, gbcrMs: Math.round(cost.gbcrMs) },
    errors,
  }
  writeFileSync(join(artifacts, `long-send-timeline-${tag}.json`),
    JSON.stringify({ sentAt, summary, samples }, null, 1))
  console.log(JSON.stringify(summary, null, 2))
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (host?.connected) host.send({ type: 'stop' })
  if (host && host.exitCode === null) setTimeout(() => { if (host.exitCode === null) host.kill() }, 5000).unref()
  if (mock.exitCode === null) mock.kill()
}
