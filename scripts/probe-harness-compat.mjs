#!/usr/bin/env node
/**
 * Windows-capable harness-compatibility probe.
 *
 * Boots an ISOLATED harness host (temp DSH_HOME cloned from the live profile,
 * mock LLM), drives one streaming reply in a real Chromium page, and reports
 * whether the smooth-stream renderer actually owns the assistant row and
 * whether the Think block auto-expands while reasoning streams.
 *
 * The isolated home reuses the profile's node_modules through a directory
 * junction, so the probed plugin is the working tree itself — a rebuild is
 * what the next probe run serves.
 *
 * usage: node scripts/probe-harness-compat.mjs [--keep] [--headed] [--url <url>] [--seconds 14]
 */
import { chromium } from 'playwright-core'
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm, writeFile, symlink } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const flag = name => args.includes(name)
const value = (name, fallback) => {
  const index = args.indexOf(name)
  return index === -1 ? fallback : args[index + 1]
}

const KEEP = flag('--keep')
const HEADED = flag('--headed')
const SECONDS = Number(value('--seconds', '14'))
const GIVEN_URL = value('--url', undefined)
const PROMPT = value('--prompt', '请用至少八百字详细介绍量子计算的基本原理，尽量分多段展开。')
/** Pin one live preference through the overlay, to prove the served Config drives behavior. */
const THINK_AUTO_EXPAND = value('--think-auto-expand', undefined)
const MOCK_URL = 'http://127.0.0.1:49731'
const MOCK_KEY = 'mock'

const REAL_HOME = process.env.DSH_HOME_REAL ?? join(process.env.USERPROFILE ?? '', '.dsh')
const DSH_BIN = process.env.DSH_PROBE_DSH ?? join(process.env.APPDATA ?? '', 'npm/node_modules/@deepseek-ai/dsh/lib/bin.js')
const CHROME = process.env.DSH_PROBE_CHROME
  ?? join(process.env.LOCALAPPDATA ?? '', 'ms-playwright/chromium-1208/chrome-win64/chrome.exe')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function ensureMockServer() {
  try {
    const response = await fetch(`${MOCK_URL}/v1/models`)
    if (response.ok) return { started: false }
  } catch {}
  const child = spawn(process.execPath, [new URL('./mock-llm-server.mjs', import.meta.url).pathname.slice(1)], {
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  for (let index = 0; index < 40; index += 1) {
    await sleep(250)
    try {
      const response = await fetch(`${MOCK_URL}/v1/models`)
      if (response.ok) return { started: true, child }
    } catch {}
  }
  throw new Error('mock LLM did not come up')
}

/**
 * Build one throwaway home: the live profile's composition, the live workspace
 * list, the live plugin sources (junction), and a mock model selection.
 */
async function bootHost() {
  const tmp = await mkdtemp(join(tmpdir(), 'dsh-probe-'))
  const home = join(tmp, 'home')
  const profile = join(home, 'profiles', 'web')
  await mkdir(profile, { recursive: true })
  const source = join(REAL_HOME, 'profiles', 'web')
  for (const file of ['package.json', 'cordis.yml', 'cordis.patch.yml', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
    if (existsSync(join(source, file))) await cp(join(source, file), join(profile, file))
  }
  await symlink(join(source, 'node_modules'), join(profile, 'node_modules'), 'junction')
  if (existsSync(join(REAL_HOME, 'storages'))) {
    await cp(join(REAL_HOME, 'storages'), join(home, 'storages'), { recursive: true })
  }
  await writeFile(join(home, 'settings.yaml'), `ui-onboarding:
  welcomeNoticeVersion: 2026-08-13.1
ui-theme:
  preference: dark
agent-default-model:
  model: mock-stream
  provider: dsh-mock
llm-pi-ai:
  providers:
    dsh-mock:
      apiKeyEnv: DSH_MOCK_KEY
      api: openai-completions
      baseURL: ${MOCK_URL}/v1
      models:
        - id: mock-stream
          name: mock-stream
          reasoningEfforts:
            max: max
`)
  // Other profile plugins are switched off in the probe: they are not the
  // subject, and a single one of them can cover the whole page with its own
  // modal and swallow every synthetic click the probe makes.
  const otherPlugins = value('--keep-plugins', undefined) === undefined
    ? ['smooth-cursor-global', 'token-wall', 'vscode-terminal-style', 'advanced-thinking',
      'auto-memory', 'harness-fluid-background', 'harness-proxy']
      .map(id => `- id: ${id}\n  disabled: true\n`).join('')
    : ''
  await writeFile(join(home, 'port-zero.yml'), `- id: webserver
  config:
    host: 127.0.0.1
    port: 0
${otherPlugins}${THINK_AUTO_EXPAND === undefined
    ? ''
    : `- id: smooth-stream
  config:
    thinkAutoExpand: ${THINK_AUTO_EXPAND === 'true' ? 'true' : 'false'}
`}`)
  const child = spawn(process.execPath, [
    DSH_BIN, '--profile', 'web', '--patch', join(home, 'port-zero.yml'), '--no-open',
  ], {
    cwd: home,
    env: { ...process.env, DSH_HOME: home, DSH_MOCK_KEY: MOCK_KEY },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`host boot timeout. log:\n${log.slice(-4000)}`)), 120_000)
    const onChunk = buffer => {
      log += buffer.toString()
      const match = /http:\/\/127\.0\.0\.1:(\d+)\/\?token=([A-Za-z0-9_-]+)/.exec(log)
      if (match) {
        clearTimeout(timer)
        resolve(match[0])
      }
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    child.on('exit', code => reject(new Error(`host exited early (${code}). log:\n${log.slice(-4000)}`)))
  })
  return { tmp, home, child, url, logOf: () => log }
}

/**
 * Drive the Settings → Plugins page to the smooth-stream switch and save it.
 *
 * Selectors follow the Host's own markup: the sidebar-foot settings trigger is
 * the `settings.trigger` slot, the Plugins section is the navigation entry
 * whose label matches the section name, an official plugin is the card with
 * `data-plugin-item`, and the entry's own form renders inside
 * `section[data-plugin-config]`. Every step reports what it found, so a
 * harness that moves the surface is diagnosable from the probe output alone.
 * @param page - The loaded conversation page.
 * @param field - Preference label to toggle (matched as a substring).
 * @returns What the page was asked for and whether the save was clicked.
 */
async function driveSettingsPage(page, field) {
  const report = { field, steps: [], dom: {} }
  const step = async (name, action) => {
    try {
      const outcome = await action()
      report.steps.push(`${name}:${outcome === undefined ? 'ok' : String(outcome)}`)
      return outcome
    } catch (error) {
      report.steps.push(`${name}:FAILED ${String(error).split('\n')[0].slice(0, 120)}`)
      return undefined
    }
  }
  /** A harness confirmation mask swallows pointer events; clear it first. */
  const clearMask = async () => {
    await page.evaluate(() => {
      for (const mask of document.querySelectorAll('[class*="confirmmask"]')) {
        const button = [...mask.querySelectorAll('button')]
          .find(candidate => /取消|关闭|知道了|Cancel|Close|Dismiss/.test(candidate.textContent ?? ''))
        button?.click()
      }
    })
    await sleep(300)
  }
  const click = async (selector) => {
    await clearMask()
    const target = page.locator(selector).first()
    if (await target.count() === 0) return 'missing'
    await target.click({ timeout: 5000, force: true })
    await sleep(700)
    return 'clicked'
  }
  /** Click the first button whose label matches, whatever the shell calls it. */
  const clickLabel = async (pattern) => {
    await clearMask()
    const clicked = await page.evaluate((source) => {
      const wanted = new RegExp(source)
      const button = [...document.querySelectorAll('button, [role="tab"]')]
        .find(candidate => wanted.test((candidate.textContent ?? '').trim()))
      if (button === undefined) return 'missing'
      button.click()
      return 'clicked'
    }, pattern.source)
    await sleep(800)
    return clicked
  }

  await step('settings-trigger', () => click('[data-slot="settings.trigger"] button, [data-slot="settings.trigger"]'))
  // The settings client graph is built lazily; this plugin's page registers
  // once it provides `configForms`, and the Plugins list snapshots the entries
  // when it loads. Let the graph settle before asking for the list.
  await sleep(2500)
  report.dom.slots = await page.evaluate(() =>
    [...document.querySelectorAll('[data-slot]')]
      .map(node => node.getAttribute('data-slot'))
      .filter((name, index, all) => all.indexOf(name) === index)
      .slice(0, 40))
  report.dom.clickables = await page.evaluate(() =>
    [...document.querySelectorAll('button, [role="tab"], [role="button"], li')]
      .filter(node => (node.textContent ?? '').trim().length > 0 && (node.textContent ?? '').length < 24)
      .slice(0, 30)
      .map(node => `${node.tagName.toLowerCase()}${node.getAttribute('role') === null ? '' : `[${node.getAttribute('role')}]`}: ${(node.textContent ?? '').trim()}`))
  // The section is labelled 内置插件 in this locale (English: Plugins).
  await step('plugins-section', () => clickLabel(/^(内置插件|Plugins)$/))
  // The plugins page loads its inventory asynchronously; wait for any card
  // before asking whether this plugin's own card is among them.
  await step('plugins-list', async () => {
    try {
      await page.waitForSelector('[data-plugin-item], [data-plugin-package]', { timeout: 8000 })
      return 'rendered'
    } catch {
      return 'empty'
    }
  })
  report.dom.items = await page.evaluate(() =>
    [...document.querySelectorAll('[data-plugin-item]')].map(node => node.getAttribute('data-plugin-item')))
  report.dom.pageText = await page.evaluate(() =>
    (document.querySelector('[data-slot="main"]')?.textContent ?? '').slice(0, 1500))
  await step('plugin-card', () => click('[data-plugin-item="smooth-stream"]'))
  report.dom.configSection = await page.evaluate(() =>
    document.querySelector('section[data-plugin-config]') !== null)
  report.dom.panelText = await page.evaluate(() =>
    (document.querySelector('[data-slot="settings.section"]')?.textContent ?? '').slice(0, 400))

  await step('toggle', async () => {
    const toggled = await page.evaluate((needle) => {
      const scope = document.querySelector('section[data-plugin-config]') ?? document
      for (const row of scope.querySelectorAll('label, div')) {
        if (!(row.textContent ?? '').includes(needle)) continue
        const input = row.querySelector('input[type="checkbox"], input[type="radio"]')
        if (input === null) continue
        input.click()
        return input.checked ? 'checked' : 'unchecked'
      }
      return 'missing'
    }, field)
    return toggled
  })
  await step('save', async () => {
    await sleep(300)
    const saved = await page.evaluate(() => {
      const scope = document.querySelector('section[data-plugin-config]') ?? document
      const button = [...scope.querySelectorAll('button')]
        .find(candidate => /^(保存|Save)$/.test((candidate.textContent ?? '').trim()))
      if (button === undefined || button.disabled) return 'missing'
      button.click()
      return 'clicked'
    })
    await sleep(1500)
    return saved
  })
  await step('close-settings', async () => {
    await page.keyboard.press('Escape')
    await sleep(400)
    return 'ok'
  })
  return report
}

/**
 * Open the settings page and drive it to the smooth-stream switch.
 *
 * The settings phase owns its OWN page: driving it inside the conversation page
 * leaves the settings panel over the composer, so the streaming phase that
 * follows can neither focus the editor nor be trusted. The panel is also given
 * time to load the lazily-built settings client graph, because this plugin's
 * page registers once that graph provides `configForms` — a Plugins list
 * snapshotted before then simply has no card to find.
 * @param browser - The launched browser.
 * @param url - Application URL.
 * @param field - Preference label to toggle (matched as a substring).
 * @returns What the page was asked for, and what it found.
 */
async function driveSettingsInOwnPage(browser, url, field) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const errors = []
  page.on('console', message => {
    if (message.type() === 'error') errors.push(`[error] ${message.text().slice(0, 200)}`)
  })
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.waitForSelector('[data-slot="settings.trigger"]', { timeout: 30_000 })
    await sleep(1500)
    const report = await driveSettingsPage(page, field)
    report.errors = errors.slice(0, 4)
    return report
  } finally {
    await page.close().catch(() => {})
  }
}

async function driveOnce(browser, url) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const consoleHits = []
  const pageErrors = []
  page.on('console', message => {
    const text = message.text()
    if (message.type() === 'error' || message.type() === 'warning') {
      consoleHits.push(`[${message.type()}] ${text.slice(0, 400)}`)
    }
  })
  page.on('pageerror', error => { pageErrors.push(String(error).slice(0, 600)) })
  const failures = []
  page.on('response', response => {
    if (response.status() >= 400) failures.push(`${String(response.status())} ${response.url().slice(0, 160)}`)
  })

  const result = { consoleHits, pageErrors, failures }
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  await page.waitForSelector('[data-conversation-scroll]', { timeout: 30_000 })
  await sleep(1500)

  // A cloned home may still open the workspace picker first.
  try {
    const picker = page.locator('[data-workspace-picker] button, button:has-text("选择")').first()
    if (await picker.count() > 0) await picker.click({ timeout: 2000 })
  } catch {}
  try {
    await page.locator('button[aria-label="新建会话"]').last().click({ timeout: 4000 })
    await sleep(800)
  } catch {}
  result.model = await page.evaluate(() =>
    document.querySelector('button[aria-label^="选择模型"]')?.getAttribute('aria-label') ?? '')

  // Optional: flip one switch from the Plugins page before any reply streams,
  // so the run also proves the write path (page -> settings document -> the
  // behavior the switch names) rather than only the read path.
  if (flag('--settings-ui')) {
    result.settingsUi = await driveSettingsInOwnPage(browser, url, value('--toggle', 'thinkAutoExpand'))
    // Printed as soon as it is known: a later phase failing must not cost the
    // evidence this run was started for.
    console.log('settingsUi:', JSON.stringify(result.settingsUi, null, 1))
  }

  const editor = page.locator('[contenteditable="true"]').first()
  try {
    await editor.click({ timeout: 10_000 })
    await editor.type(PROMPT, { delay: 4 })
  } catch (error) {
    result.composerFailure = String(error).split('\n')[0].slice(0, 200)
  }
  await sleep(400)
  const sent = await page.evaluate(() => {
    const send = [...document.querySelectorAll('button')]
      .find(button => (button.getAttribute('aria-label') ?? '').includes('发送'))
    if (send && !send.disabled) { send.click(); return 'clicked-send' }
    return 'send-disabled'
  })
  if (sent !== 'clicked-send') await page.keyboard.press('Enter')
  result.sent = sent

  await page.evaluate(() => {
    window.__probe = { frames: [] }
    const record = () => {
      const port = document.querySelector('[data-conversation-scroll]')
      if (port) {
        const think = port.querySelector('[data-variant="think"]')
        const row = think?.querySelector('[data-disclosure-row]') ?? null
        window.__probe.frames.push({
          t: performance.now(),
          streaming: port.querySelector('[data-streaming]') !== null,
          think: think !== null,
          // `data-disclosure-content` and `data-follow-end` exist only in the
          // plugin fork of the disclosure chrome, never in the shipped row.
          pluginDisclosure: port.querySelector('[data-disclosure-content]') !== null,
          pluginSummary: port.querySelector('[data-follow-end]') !== null,
          followOwned: port.hasAttribute('data-follow-owned'),
          thinkExpanded: row?.getAttribute('aria-expanded') === 'true',
          expandedByPolicy: think?.getAttribute('data-expanded') === 'true',
          len: (port.textContent ?? '').length,
        })
      }
      requestAnimationFrame(record)
    }
    requestAnimationFrame(record)
  })
  result.beforeText = await page.evaluate(() =>
    (document.querySelector('[data-conversation-scroll]')?.textContent ?? '').slice(-300))
  await sleep(SECONDS * 1000)
  const frames = await page.evaluate(() => window.__probe.frames)
  result.transcriptTail = await page.evaluate(() =>
    (document.querySelector('[data-conversation-scroll]')?.textContent ?? '').slice(-400))
  result.errorRows = await page.evaluate(() =>
    [...document.querySelectorAll('[data-chat-flow-kind="turn-error"], [data-variant="error"], .dsh-turn-error')]
      .map(node => (node.textContent ?? '').slice(0, 200)))
  const last = await page.evaluate(() => {
    const port = document.querySelector('[data-conversation-scroll]')
    const think = port?.querySelector('[data-variant="think"]')
    const row = think?.querySelector('[data-disclosure-row]') ?? null
    const body = think?.querySelector('[data-disclosure-content]') ?? null
    return {
      think: think !== null,
      thinkExpanded: row?.getAttribute('aria-expanded') === 'true',
      bodyAttribute: body?.getAttribute('data-collapsed') ?? null,
      bodyText: (body?.textContent ?? '').slice(0, 80),
      pluginMarkers: document.querySelectorAll('[data-disclosure-content]').length,
      // One row per rendered member: a renderer that ignores `groupPart` draws
      // the Think row in both the reasoning and the response member.
      thinkRows: document.querySelectorAll('[data-variant="think"]').length,
      // The mock answers in 14 labelled paragraphs; the answer appears once.
      answerParagraphs: ((port?.textContent ?? '').match(/第14段/g) ?? []).length,
      followOwned: port?.hasAttribute('data-follow-owned') ?? false,
    }
  })
  result.frames = frames.length
  result.streamingFrames = frames.filter(frame => frame.streaming).length
  result.thinkFrames = frames.filter(frame => frame.think).length
  result.pluginDisclosureFrames = frames.filter(frame => frame.pluginDisclosure).length
  result.pluginSummaryFrames = frames.filter(frame => frame.pluginSummary).length
  result.followOwnedFrames = frames.filter(frame => frame.followOwned).length
  result.thinkExpandedFrames = frames.filter(frame => frame.thinkExpanded).length
  result.thinkExpandedWhileStreaming = frames.filter(frame => frame.thinkExpanded && frame.streaming).length
  result.expandedByPolicyFrames = frames.filter(frame => frame.expandedByPolicy).length
  result.growth = frames.length > 1 ? frames.at(-1).len - frames[0].len : 0
  result.settingsChannel = await page.evaluate(async () => {
    const response = await fetch('api/smooth-stream/settings.read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'probe-read', method: 'settings.read', payload: {} }),
    })
    const text = await response.text()
    return { status: response.status, body: text.slice(0, 300) }
  })
  result.last = last
  await page.close()
  return result
}

const mock = await ensureMockServer()
let host
let browser
try {
  const target = GIVEN_URL ?? (host = await bootHost()).url
  console.log(`probe target: ${target}`)
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: !HEADED,
    args: ['--force-device-scale-factor=1'],
  })
  const result = await driveOnce(browser, target)
  console.log(JSON.stringify(result, null, 1))
  if (host !== undefined && flag('--settings-ui')) {
    // The write path's durable half: a saved switch must appear in the profile
    // patch the Host settings document persists into.
    const patch = join(host.home, 'profiles', 'web', 'cordis.patch.yml')
    console.log('--- profile patch after the settings phase ---')
    console.log(existsSync(patch) ? readFileSync(patch, 'utf8').slice(-1200) : `${patch} missing`)
  }
  if (host !== undefined && (result.streamingFrames === 0 || result.consoleHits.length > 0)) {
    console.log('--- host log tail ---')
    console.log(host.logOf().slice(-4000))
  }
  const verdict = []
  verdict.push(result.pluginDisclosureFrames > 0
    ? 'PASS plugin renderer mounted'
    : 'FAIL plugin renderer never mounted (shipped row rendered instead)')
  verdict.push(result.thinkExpandedWhileStreaming > 0
    ? 'PASS Think auto-expanded while streaming'
    : 'FAIL Think never auto-expanded while streaming')
  verdict.push(result.last.thinkRows === 1
    ? 'PASS one Think row for the streaming assistant node'
    : `FAIL ${String(result.last.thinkRows)} Think rows rendered for one assistant node`)
  verdict.push(result.last.answerParagraphs <= 1
    ? 'PASS answer rendered once'
    : `FAIL the answer text rendered ${String(result.last.answerParagraphs)} times`)
  console.log(verdict.join('\n'))
  if (result.consoleHits.length > 0) console.log('console:', result.consoleHits.slice(0, 6))
  if (result.pageErrors.length > 0) console.log('page errors:', result.pageErrors.slice(0, 4))
} finally {
  await browser?.close().catch(() => {})
  if (host !== undefined) {
    if (KEEP) console.log(`kept temp home: ${host.home}`)
    else await rm(host.tmp, { recursive: true, force: true }).catch(() => {})
    host.child.kill()
  }
  if (mock.started) mock.child?.kill()
}
