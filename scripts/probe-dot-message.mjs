#!/usr/bin/env node
/** Browser rendering check against the user's Dot send-animation recording. */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, extname } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = new URL('..', import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, '')
const chrome = [process.env.DSH_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find(path => path && existsSync(path))
if (!chrome) throw new Error('Chrome or Edge is required for the Dot message probe')

await build({ entryPoints: [join(root, 'repro/dot-message.ts')], bundle: true,
  format: 'esm', platform: 'browser', target: 'chrome120',
  outfile: join(root, 'repro/dot-message.bundle.js'), logLevel: 'warning' })
const mime = { '.html': 'text/html', '.js': 'text/javascript' }

/**
 * Frame-to-frame movement left over at the echo -> real handoff, after the
 * transcript scroll and any flow translate are accounted for. The capsule is in
 * flight when the swap happens, so a real jump is what stands out against the
 * median motion of the surrounding frames, not against a stationary flow.
 */
function swapJump(samples) {
  const index = samples.findIndex((sample, i) => i > 0 && sample.kind === 'user' && samples[i - 1]?.kind === 'echo')
  if (index < 1) return { index: -1, jump: null, median: 0 }
  const residual = (sample, previous) => Math.max(0, Math.abs((sample.top ?? 0) - (previous.top ?? 0))
    - Math.abs((sample.scrollTop ?? 0) - (previous.scrollTop ?? 0))
    - Math.abs((sample.flowTop ?? 0) - (previous.flowTop ?? 0)))
  const motion = samples.slice(1).map((sample, i) => residual(sample, samples[i])).sort((a, b) => a - b)
  return { index, jump: residual(samples[index], samples[index - 1]),
    median: motion.length === 0 ? 0 : motion[Math.floor(motion.length / 2)] }
}
const server = createServer((request, response) => {
  try {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    const body = readFileSync(join(root, 'repro', pathname === '/' ? 'dot-message.html' : pathname.slice(1)))
    response.writeHead(200, { 'content-type': mime[extname(pathname)] ?? 'application/octet-stream' })
    response.end(body)
  } catch { response.writeHead(404); response.end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const browser = await chromium.launch({ executablePath: chrome, headless: true })
const page = await browser.newPage({ viewport: { width: 846, height: 234 } })
const errors = []
page.on('pageerror', error => errors.push(String(error)))
const path = join(root, 'repro/artifacts')
mkdirSync(path, { recursive: true })
try {
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html`)
  await page.waitForFunction(() => window.__dot?.ready)
  const nativeColor = await page.locator('.host_bubble').first().evaluate(element => getComputedStyle(element).backgroundColor)
  const composerTop = await page.locator('[data-composer-card]').evaluate(element => element.getBoundingClientRect().top)
  await page.screenshot({ path: join(path, 'dot-before.png') })
  const cdp = await page.context().newCDPSession(page)
  const frames = []
  cdp.on('Page.screencastFrame', frame => {
    frames.push({ time: frame.metadata.timestamp * 1000, data: frame.data })
    void cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1, maxWidth: 846, maxHeight: 234 })
  await page.waitForTimeout(120)
  const sent = await page.evaluate(() => { window.__dot.samples.length = 0; return { start: performance.now(), epoch: performance.timeOrigin } })
  const start = sent.start
  await page.locator('#send').click()
  await page.waitForSelector('[data-smooth-funnel-visual]')
  const directAnchored = await page.locator('[data-smooth-funnel-visual]').evaluate(element =>
    element.parentElement?.matches('[data-chat-flow]') ?? false)
  const compositorOnly = await page.evaluate(() => {
    const animated = document.querySelectorAll('[data-smooth-funnel-visual], [data-smooth-funnel-label], .row.user:last-child .host_bubble')
    const frames = [...animated].flatMap(element => element.getAnimations()
      .flatMap(animation => animation.effect?.getKeyframes() ?? []))
    return frames.length > 0 && frames.every(frame => Object.keys(frame)
      .every(key => ['transform', 'opacity', 'clipPath', 'offset', 'computedOffset', 'easing', 'composite'].includes(key)))
  })
  await page.waitForTimeout(55)
  await page.screenshot({ path: join(path, 'dot-wide-capsule.png') })
  await page.waitForTimeout(110)
  await page.screenshot({ path: join(path, 'dot-entering.png') })
  await page.waitForTimeout(550)
  await page.screenshot({ path: join(path, 'dot-sent.png') })
  await page.waitForTimeout(400)
  await page.screenshot({ path: join(path, 'dot-after-reply.png') })
  await cdp.send('Page.stopScreencast')
  const result = await page.evaluate(() => ({
    samples: window.__dot.samples,
    latest: [...document.querySelectorAll('.row.user')].at(-1)?.querySelector('.host_bubble')?.textContent,
    finalWidth: [...document.querySelectorAll('.row.user')].at(-1)?.querySelector('.host_bubble')?.getBoundingClientRect().width,
    inline: (() => {
      const bubble = [...document.querySelectorAll('.row.user')].at(-1)?.querySelector('.host_bubble')
      const stack = bubble?.parentElement
      return bubble ? {
        maxWidth: bubble.style.maxWidth, height: bubble.style.height,
        overflow: bubble.style.overflow, whiteSpace: bubble.style.whiteSpace,
        boxSizing: bubble.style.boxSizing, stackWidth: stack?.style.width ?? '',
      } : null
    })(),
    addedStatus: document.querySelectorAll('[data-smooth-send-status], [data-smooth-read]').length,
    addedPaint: document.querySelectorAll('[data-smooth-send-bubble]').length,
  }))
  const inFlight = result.samples.filter(item => item.t > start + 16 && item.t < start + 240 && item.count === 2)
  const sentBubble = result.samples.filter(item => item.count === 2)
  const issues = []
  if (inFlight.length < 3) issues.push('too few entrance frames')
  if (!compositorOnly) issues.push('animation contains a layout property')
  if (!inFlight.some(item => item.animations > 0)) issues.push('the new bubble did not animate in place')
  if (!directAnchored) issues.push('existing conversation visual was not anchored to the scrolling flow')
  const widths = inFlight.map(item => item.width).filter(value => value !== null)
  if (!(widths[0] > result.finalWidth * 3)) issues.push('the wide capsule did not contract')
  const minimumWidth = Math.min(...sentBubble.map(item => item.width).filter(width => width !== null))
  // The capsule leaves the composer as a wide box and pinches just under the
  // bubble before it opens again, in existing conversations too: the flight now
  // starts at the input box everywhere, so the same contraction is expected.
  if (!(minimumWidth < result.finalWidth - 2)) issues.push('existing conversation never pinched narrower than the finished bubble')
  if (!(widths[0] > minimumWidth * 2.5)) issues.push('existing conversation did not contract from the composer width')
  const echoStackWidths = sentBubble.filter(item => item.kind === 'echo' && item.animations > 0)
    .map(item => item.stackWidth).filter(width => width !== null)
  if (echoStackWidths.length > 3 && Math.max(...echoStackWidths) - Math.min(...echoStackWidths) > 2) {
    issues.push('bubble width reflowed its transcript stack')
  }
  if (inFlight.some(item => item.color !== nativeColor)) issues.push('native bubble color changed')
  if (result.samples.some(item => item.fixedGhosts > 1) || result.samples.at(-1)?.fixedGhosts !== 0) {
    issues.push('a duplicate or lingering funnel visual was created')
  }
  if (result.latest !== '你好') issues.push('message was lost')
  if (result.inline === null || Object.values(result.inline).some(value => value !== '')) {
    issues.push('animation left layout styles on the native message')
  }
  if (result.addedStatus !== 0 || result.addedPaint !== 0) issues.push('plugin added a status or paint override')
  if (errors.length) issues.push(`page errors: ${errors.join('; ')}`)
  let preview = null
  if (frames.length >= 4) {
    const dir = join(path, 'dot-preview-frames')
    mkdirSync(dir, { recursive: true })
    const from = sent.epoch + sent.start - 120
    const to = sent.epoch + sent.start + 1500
    let index = 0
    for (let time = from; time < to; time += 1000 / 30) {
      const closest = frames.reduce((best, frame) =>
        Math.abs(frame.time - time) < Math.abs(best.time - time) ? frame : best)
      writeFileSync(join(dir, `${String(index++).padStart(3, '0')}.png`), Buffer.from(closest.data, 'base64'))
    }
    const video = join(path, 'dot-message-preview.mp4')
    const encoded = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', '30',
      '-i', join(dir, '%03d.png'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', video],
    { windowsHide: true, encoding: 'utf8' })
    if (encoded.status === 0) preview = video
    else issues.push(`video encode: ${encoded.error?.message ?? encoded.stderr}`)
  }
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html?ackMs=40&shift=40`)
  await page.waitForFunction(() => window.__dot?.ready)
  await page.evaluate(() => { window.__dot.samples.length = 0 })
  await page.locator('#send').click()
  await page.waitForTimeout(300)
  const quickSamples = await page.evaluate(() => window.__dot.samples.filter(sample => sample.count === 2))
  const quick = quickSamples.map(sample => sample.width)
  if (quick.length < 5) issues.push('fast acknowledgement was not recorded')
  if (quick.at(0) < (Math.min(...quick) * 2)) issues.push('fast acknowledgement did not begin as a wide capsule')
  const replacementIndex = quickSamples.findIndex((sample, index) => index > 0 && sample.kind === 'user' && quickSamples[index - 1]?.kind === 'echo')
  const beforeAck = quickSamples[replacementIndex - 1]
  const afterAck = quickSamples[replacementIndex]
  const ackJump = swapJump(quickSamples)
  if (ackJump.index < 1 || ackJump.jump === null || ackJump.jump > ackJump.median * 3 + 20) {
    issues.push('acknowledgement jumped the funnel away from its scrolling flow')
  }
  const ackElapsed = afterAck && beforeAck ? afterAck.t - beforeAck.t : 0
  if (beforeAck?.width === null || afterAck?.width === null
    || Math.abs(afterAck.width - beforeAck.width) > Math.max(20, 10 + ackElapsed * 10)) {
    issues.push('acknowledgement reset the capsule width')
  }
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html?ackMs=40&shift=40&shiftAtAck=1`)
  await page.waitForFunction(() => window.__dot?.ready)
  await page.evaluate(() => { window.__dot.samples.length = 0 })
  await page.locator('#send').click()
  await page.waitForTimeout(300)
  const sameTurn = await page.evaluate(() => window.__dot.samples.filter(sample => sample.count === 2))
  const sameTurnJump = swapJump(sameTurn)
  if (sameTurnJump.index < 1 || sameTurnJump.jump === null
    || sameTurnJump.jump > sameTurnJump.median * 3 + 20) {
    issues.push('same-turn layout change jumped the funnel away from its flow')
  }
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html?ackMs=40&removeComposerAtAck=1`)
  await page.waitForFunction(() => window.__dot?.ready)
  await page.locator('#send').click()
  await page.waitForTimeout(500)
  const failedRetargetVisuals = await page.locator('[data-smooth-funnel-visual], [data-smooth-funnel-label]').count()
  if (failedRetargetVisuals !== 0) issues.push('failed retarget left temporary visuals behind')
  const longMessage = 'ordinary English words '.repeat(35) + '\n' + '第二行较长的消息 '.repeat(20)
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html?message=${encodeURIComponent(longMessage)}`)
  await page.waitForFunction(() => window.__dot?.ready)
  await page.locator('#send').click()
  await page.waitForSelector('[data-smooth-funnel-label]')
  const labelBounds = await page.locator('[data-smooth-funnel-label]').evaluate(element => {
    const rect = element.getBoundingClientRect()
    const paint = getComputedStyle(element)
    const ghost = document.querySelector('[data-smooth-funnel-visual]')
    const surface = ghost.getBoundingClientRect()
    const rightClip = Number.parseFloat(/inset\(\s*[\d.]+px\s+([\d.]+)px/.exec(paint.clipPath)?.[1] ?? '0')
    return { width: rect.width, height: rect.height, right: rect.right, scrollWidth: element.scrollWidth,
      bottom: rect.bottom, overflow: paint.overflow, clipPath: paint.clipPath,
      ghostLayoutWidth: Number.parseFloat(ghost.style.width), ghostLayoutHeight: Number.parseFloat(ghost.style.height),
      ghostVisualRight: surface.right, ghostVisualBottom: surface.bottom, visibleRight: rect.right - rightClip }
  })
  if (!(labelBounds.width <= labelBounds.ghostLayoutWidth && labelBounds.height <= labelBounds.ghostLayoutHeight
    && labelBounds.overflow === 'hidden' && labelBounds.clipPath.startsWith('inset(')
    && labelBounds.visibleRight <= labelBounds.ghostVisualRight + 6
    && labelBounds.bottom <= labelBounds.ghostVisualBottom + 6)) {
    issues.push('long message text was not clipped to the capsule')
  }
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html?history=200`)
  await page.waitForFunction(() => window.__dot?.ready)
  await page.evaluate(() => { window.__dot.samples.length = 0 })
  await page.locator('#send').click()
  await page.waitForTimeout(650)
  const stressFrames = await page.evaluate(() => window.__dot.samples.filter(sample => sample.animations > 0).map(sample => sample.t))
  const intervals = stressFrames.slice(1).map((time, index) => time - stressFrames[index]).sort((a, b) => a - b)
  const p95FrameMs = intervals[Math.floor(intervals.length * 0.95)] ?? null
  if (intervals.length < 10) issues.push('long transcript produced too few animation frames')
  if (p95FrameMs !== null && p95FrameMs > 25) issues.push('long transcript had frame stalls above 25ms')
  await page.setViewportSize({ width: 846, height: 700 })
  await page.goto(`http://127.0.0.1:${server.address().port}/dot-message.html?empty=1`)
  await page.waitForFunction(() => window.__dot?.ready)
  await page.evaluate(() => { window.__dot.samples.length = 0 })
  await page.locator('#send').click()
  await page.waitForTimeout(800)
  const firstSend = await page.evaluate(() => {
    const frames = window.__dot.samples.filter(sample => sample.count === 1 && sample.width !== null)
    return {
      startTop: frames[0]?.top ?? null,
      startWidth: frames[0]?.width ?? null,
      neckWidth: Math.min(...frames.map(frame => frame.width)),
      endTop: frames.at(-1)?.top ?? null,
      endWidth: frames.at(-1)?.width ?? null,
      composerPositions: new Set(frames.map(frame => Math.round(frame.composerTop))).size,
      composerStartTop: frames[0]?.composerTop ?? null,
      composerEndTop: frames.at(-1)?.composerTop ?? null,
      composerTravel: Math.max(...frames.map(frame => frame.composerTop))
        - Math.min(...frames.map(frame => frame.composerTop)),
    }
  })
  if (!(firstSend.startTop > 200 && firstSend.endTop < 100)) issues.push('empty-chat funnel did not travel from composer to message slot')
  if (!(firstSend.startWidth > firstSend.endWidth * 2 && firstSend.neckWidth < firstSend.endWidth - 2)) {
    issues.push('empty-chat send did not pinch and reopen')
  }
  if (!(firstSend.composerPositions > 5 && firstSend.composerTravel > 150)) {
    issues.push('empty-chat composer did not move smoothly to the bottom')
  }
  console.log(JSON.stringify({ entranceFrames: inFlight.length, nativeColor,
    capsuleWidth: widths[0], neckWidth: minimumWidth, settledWidth: result.finalWidth,
    artifacts: ['dot-before.png', 'dot-wide-capsule.png', 'dot-entering.png', 'dot-sent.png', 'dot-after-reply.png'], preview,
    fastAckFrames: quick.length, ackTopChange: afterAck && beforeAck ? afterAck.top - beforeAck.top : null,
    ackWidthChange: afterAck && beforeAck ? afterAck.width - beforeAck.width : null,
    sameTurnJump: sameTurnJump.jump, ackJump: ackJump.jump, medianFrameMotion: ackJump.median,
    longTranscriptFrames: stressFrames.length, p95FrameMs, firstSend, directAnchored, compositorOnly,
    failedRetargetVisuals, labelBounds,
    issues }, null, 2))
  if (issues.length) process.exitCode = 1
} finally {
  await browser.close()
  server.close()
}
