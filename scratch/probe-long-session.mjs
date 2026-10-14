#!/usr/bin/env node
/**
 * Reproduce "long conversation drops frames, switching away and back fixes it"
 * in a real isolated DSH.
 *
 * Measures the same send twice: after N turns of accumulated session state, and
 * again after a page reload that re-mounts the SAME transcript. If the reload is
 * much smoother, the cost is accumulated per-turn state (leaked frame tasks /
 * observers), not the number of rows in the DOM.
 *
 * Usage: node scratch/probe-long-session.mjs [turns]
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
const turns = Number(process.argv[2] ?? 10)
const desktopProfile = 'C:/Users/scyh/.dsh/profiles/desktop'
const electron = 'D:/appinstall/deepseekharness/DeepSeek Harness.exe'
const chrome = [process.env.DSH_CHROME, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(path => path && existsSync(path))
if (!chrome) throw new Error('Chrome or Edge is required')

const artifacts = join(root, 'repro/artifacts')
mkdirSync(artifacts, { recursive: true })
const home = mkdtempSync(join(tmpdir(), 'dsh-long-session-'))
const profile = join(home, 'profiles/desktop')
mkdirSync(profile, { recursive: true })
copyFileSync(join(desktopProfile, 'package.json'), join(profile, 'package.json'))
copyFileSync(join(desktopProfile, 'cordis.yml'), join(profile, 'cordis.yml'))
symlinkSync(join(desktopProfile, 'node_modules'), join(profile, 'node_modules'), 'junction')
const patches = yaml.load(readFileSync(join(desktopProfile, 'cordis.patch.yml'), 'utf8'))
const model = patches.find(entry => entry.id === 'agent-default-model')
const llm = patches.find(entry => entry.id === 'llm-pi-ai')
model.config = { provider: 'dsh-mock', model: 'mock-stream' }
llm.config = { providers: { 'dsh-mock': { apiKeyEnv: 'DSH_MOCK_KEY', api: 'openai-completions',
  baseURL: 'http://127.0.0.1:49731/v1', models: [{ id: 'mock-stream', name: 'mock-stream' }] } } }
writeFileSync(join(profile, 'cordis.patch.yml'), yaml.dump(patches.map(entry => entry.id === 'smooth-stream'
  // Reveal fast enough that a 2600-character mock reply streams inside the
  // measurement window instead of taking half a minute to drain.
  ? { ...entry, config: { ...entry.config, revealCharsPerSec: 600 } }
  : entry)))

const hostScript = join(home, 'host.mjs')
writeFileSync(hostScript, `
import { pathToFileURL } from 'node:url'
const anchor = 'D:/appinstall/deepseekharness/resources/app.asar/dsh'
const { runProfile } = await import(pathToFileURL(anchor + '/node_modules/@deepseek-ai/dsh/lib/profile-boot.js').href)
const { loadProfileDirectory, loadLayeredEnv } = await import(pathToFileURL(anchor + '/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js').href)
const dir = process.env.DSH_HOME + '/profiles/desktop'
const installAnchor = anchor + '/node_modules/@deepseek-ai/dsh/package.json'
const profile = loadProfileDirectory('dsh', dir, installAnchor)
const { ctx, shutdown } = await runProfile({ environment: loadLayeredEnv('dsh'), profile: 'desktop', resolvedProfile: { profile, installAnchor }, patchFiles: [], args: ['--no-open', '--port', '19393'] })
process.send?.({ type: 'ready', url: ctx.connection.authenticatedUrl('http://127.0.0.1:' + ctx.webServer.port) })
process.on('message', msg => { if (msg?.type === 'stop') void shutdown.shutdown(0).then(() => process.exit(0)) })
`)

const mock = spawn(process.execPath, [join(root, 'scripts/mock-llm-server.mjs')], {
  cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  env: { ...process.env, DSH_MOCK_QUICK_REQUESTS: String(turns), DSH_MOCK_QUICK_REPEAT: '1' },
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
  host = spawn(electron, [hostScript], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true })
  const url = await new Promise((ready, reject) => {
    const timer = setTimeout(() => reject(new Error('isolated DSH host timed out')), 65000)
    host.on('message', message => { if (message?.type === 'ready') { clearTimeout(timer); ready(message.url) } })
    host.once('exit', code => { clearTimeout(timer); reject(new Error(`isolated DSH exited (${code})`)) })
  })
  browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--force-device-scale-factor=1'] })
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(String(error).slice(0, 200)))
  // Installed before any app script: a frame census like the perf harness, so
  // the count of engine callbacks per frame is visible in the real app.
  await page.addInitScript(() => {
    window.__census = { frames: [], current: null, names: {} }
    const native = window.requestAnimationFrame.bind(window)
    window.requestAnimationFrame = callback => {
      const name = callback.name || 'anonymous'
      return native(time => {
        const started = performance.now()
        callback(time)
        const state = window.__census
        if (state.current !== null) {
          state.current.callbacks += 1
          state.current.ms += performance.now() - started
          state.names[name] = (state.names[name] ?? 0) + 1
        }
      })
    }
    const tick = () => {
      const state = window.__census
      const now = performance.now()
      if (state.last !== undefined) {
        state.frames.push({ dt: now - state.last, callbacks: state.current?.callbacks ?? 0, ms: state.current?.ms ?? 0 })
      }
      state.last = now
      state.current = { callbacks: 0, ms: 0 }
      native(tick)
    }
    native(tick)
  })
  const open = async () => {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    const cont = page.getByRole('button', { name: '继续' })
    await cont.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    if (await cont.isVisible().catch(() => false)) await cont.click()
    await page.locator('[data-composer-input]').waitFor({ state: 'visible', timeout: 25000 })
    await page.waitForFunction(() => document.querySelector('[data-composer-input]')?.getAttribute('contenteditable') === 'true',
      null, { timeout: 12000 }).catch(() => {})
  }
  const waitForIdle = async () => {
    await page.waitForFunction(() => {
      const flow = document.querySelector('[data-chat-flow]')
      if (!flow) return true
      const text = flow.textContent ?? ''
      const state = window.__idleState ?? (window.__idleState = { text: '', stableAt: performance.now() })
      if (state.text !== text) { state.text = text; state.stableAt = performance.now(); return false }
      return performance.now() - state.stableAt > 500
    }, null, { timeout: 90000, polling: 150 })
  }
  const cdp = await context.newCDPSession(page)
  const measure = async (label, profile = false) => {
    const composer = page.locator('[data-composer-input]')
    await page.evaluate(() => { window.__census.frames = []; window.__census.names = {} })
    await composer.fill('测一下这一轮的帧率')
    await page.waitForTimeout(150)
    if (profile) {
      await cdp.send('Profiler.enable')
      await cdp.send('Profiler.setSamplingInterval', { interval: 250 })
      await cdp.send('Profiler.start')
    }
    await composer.press('Enter')
    await page.waitForTimeout(3000)
    let profileResult = null
    if (profile) {
      const { profile: raw } = await cdp.send('Profiler.stop')
      const byId = new Map(raw.nodes.map(node => [node.id, node]))
      const interval = (raw.endTime - raw.startTime) / 1000 / Math.max(1, raw.samples?.length ?? 1)
      const self = new Map()
      const byFile = new Map()
      for (const sample of raw.samples ?? []) {
        const node = byId.get(sample)
        if (node === undefined) continue
        const frame = node.callFrame
        const file = String(frame.url).split('/').pop() || '(native)'
        const name = frame.functionName || '(anonymous)'
        const key = `${name} @ ${file}:${frame.lineNumber + 1}`
        self.set(key, (self.get(key) ?? 0) + interval)
        byFile.set(file, (byFile.get(file) ?? 0) + interval)
      }
      const totalMs = (raw.endTime - raw.startTime) / 1000
      const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 30)
        .map(([key, ms]) => `${Math.round(ms)}ms ${(ms / totalMs * 100).toFixed(1)}% ${key}`)
      const files = [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 8)
        .map(([file, ms]) => `${Math.round(ms)}ms ${(ms / totalMs * 100).toFixed(1)}% ${file}`)
      profileResult = { profileMs: Math.round(totalMs), top, files }
    }
    const result = await page.evaluate(() => {
      const frames = window.__census.frames.filter(frame => frame.dt > 1 && frame.dt < 500)
      const deltas = frames.map(frame => frame.dt).sort((a, b) => a - b)
      const callbacks = frames.map(frame => frame.callbacks)
      const rows = document.querySelectorAll('[data-chat-flow] > *').length
      return {
        frames: frames.length,
        avg: deltas.length === 0 ? null : Math.round(deltas.reduce((sum, value) => sum + value, 0) / deltas.length * 100) / 100,
        p95: deltas.length === 0 ? null : Math.round(deltas[Math.floor(deltas.length * 0.95)] * 100) / 100,
        max: deltas.length === 0 ? null : Math.round(deltas.at(-1) * 100) / 100,
        long33: deltas.filter(value => value > 33.4).length,
        callbacksAvg: callbacks.length === 0 ? null : Math.round(callbacks.reduce((sum, value) => sum + value, 0) / callbacks.length * 100) / 100,
        callbacksMax: Math.max(...callbacks),
        names: window.__census.names,
        rows,
      }
    })
    console.log(label, JSON.stringify(result))
    if (profileResult !== null) {
      console.log('  profile files:', profileResult.files.join(' | '))
      for (const entry of profileResult.top) console.log('   ', entry)
    }
    return { label, ...result, profile: profileResult }
  }

  await open()
  const composer = page.locator('[data-composer-input]')
  for (let index = 0; index < turns; index += 1) {
    await composer.fill(`第 ${index + 1} 轮：这是一条用来累积会话状态的消息。`)
    await composer.press('Enter')
    await page.waitForTimeout(900)
    await waitForIdle()
  }
  const beforeReload = await measure('after-turns  ', true)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('[data-composer-input]').waitFor({ state: 'visible', timeout: 25000 })
  await page.waitForTimeout(2500)
  const afterReload = await measure('after-reload ')
  writeFileSync(join(artifacts, 'long-session-report.json'),
    JSON.stringify({ turns, beforeReload, afterReload, errors }, null, 2))
  console.log('errors', errors.length)
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (host?.connected) host.send({ type: 'stop' })
  if (host && host.exitCode === null) setTimeout(() => { if (host.exitCode === null) host.kill() }, 5000).unref()
  if (mock.exitCode === null) mock.kill()
}
