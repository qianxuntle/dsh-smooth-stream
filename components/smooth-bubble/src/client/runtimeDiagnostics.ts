import type { RuntimeDiagnostics } from '../runtime-diagnostics.ts'

interface LongFrame extends PerformanceEntry {
  blockingDuration: number
  styleAndLayoutStart: number
  renderStart: number
  scripts: Array<{ sourceURL: string; sourceFunctionName: string; invoker: string; duration: number; forcedStyleAndLayoutDuration: number }>
}

/** Inspect actual Host structure and buffered long frames, without CDP or a panel. */
export function installRuntimeDiagnostics(publish: (value: RuntimeDiagnostics) => void): () => void {
  const longFrames: RuntimeDiagnostics['longFrames'] = []
  const wallpaperRender: NonNullable<RuntimeDiagnostics['wallpaperRender']> = []
  const outputWork: NonNullable<RuntimeDiagnostics['outputWork']> = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const upload = (): void => {
    timer = undefined
    const flows = [...document.querySelectorAll<HTMLElement>('[data-conversation-scroll] [data-chat-flow]')].slice(0, 4).map(flow => ({
      tag: flow.tagName, display: getComputedStyle(flow).display, children: flow.children.length,
      rows: [...flow.children].slice(0, 12).map(row => {
        const rect = row.getBoundingClientRect()
        return { tag: row.tagName, display: getComputedStyle(row).display,
          anchor: row.hasAttribute('data-chat-anchor-key'), children: row.children.length,
          width: rect.width, height: rect.height }
      }),
    }))
    publish({ at: Date.now(), flows, longFrames: [...longFrames], wallpaperRender: [...wallpaperRender], outputWork: [...outputWork], wallpaper: {
      active: document.documentElement.classList.contains('dsh-fluid-background-active'),
      fluidReady: document.getElementById('dsh-harness-fluid-background')?.dataset.ready === 'true',
      fishReady: document.getElementById('dsh-harness-fluid-fish')?.dataset.ready === 'true',
    } })
  }
  const schedule = (): void => { timer ??= setTimeout(upload, 250) }
  let measureObserver: PerformanceObserver | undefined
  if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes.includes('measure')) {
    measureObserver = new PerformanceObserver(list => {
      let updated = false
      for (const entry of list.getEntries()) {
        if (entry.name === 'dsh-smooth-output-work') {
          const detail = (entry as PerformanceMeasure).detail
          if (!detail || ![detail.readMs, detail.simulateMs, detail.writeMs, detail.tasks]
            .every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) continue
          outputWork.push({ atMs: entry.startTime, duration: entry.duration,
            readMs: detail.readMs, simulateMs: detail.simulateMs, writeMs: detail.writeMs, tasks: detail.tasks })
          updated = true
          continue
        }
        if (entry.name !== 'dsh-wallpaper-render') continue
        const detail = (entry as PerformanceMeasure).detail
        if (!detail || !['fluid', 'fish', 'corners'].includes(detail.phase)
          || ![detail.samples, detail.totalMs, detail.maxMs].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)) continue
        wallpaperRender.push({ phase: detail.phase, atMs: entry.startTime, windowMs: entry.duration,
          samples: detail.samples, totalMs: detail.totalMs, maxMs: detail.maxMs })
        updated = true
      }
      if (wallpaperRender.length > 12) wallpaperRender.splice(0, wallpaperRender.length - 12)
      if (outputWork.length > 12) outputWork.splice(0, outputWork.length - 12)
      if (updated) schedule()
    })
    measureObserver.observe({ type: 'measure' })
  }
  let observer: PerformanceObserver | undefined
  if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
    observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries() as LongFrame[]) {
        longFrames.push({ at: entry.startTime, duration: entry.duration, blocking: entry.blockingDuration,
          layout: entry.styleAndLayoutStart > 0 ? Math.max(0, entry.startTime + entry.duration - entry.styleAndLayoutStart) : 0,
          beforeRenderMs: entry.renderStart > 0 ? Math.max(0, entry.renderStart - entry.startTime) : entry.duration,
          renderMs: entry.renderStart > 0 ? Math.max(0, entry.startTime + entry.duration - entry.renderStart) : 0,
          beforeStyleMs: entry.renderStart > 0 && entry.styleAndLayoutStart > 0
            ? Math.max(0, entry.styleAndLayoutStart - entry.renderStart) : 0,
          scripts: (entry.scripts ?? []).slice(0, 8).map(script => ({
            source: script.sourceURL?.split(/[?#]/, 1)[0]?.split('/').at(-1) ?? '',
            fn: script.sourceFunctionName ?? '', invoker: script.invoker ?? '',
            duration: script.duration, forcedLayout: script.forcedStyleAndLayoutDuration,
          })),
        })
      }
      if (longFrames.length > 24) longFrames.splice(0, longFrames.length - 24)
      schedule()
    })
    observer.observe({ type: 'long-animation-frame', buffered: true })
  }
  schedule()
  return () => { observer?.disconnect(); measureObserver?.disconnect(); clearTimeout(timer) }
}
