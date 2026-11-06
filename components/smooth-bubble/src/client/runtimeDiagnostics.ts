import type { RuntimeDiagnostics } from '../runtime-diagnostics.ts'

interface LongFrame extends PerformanceEntry {
  blockingDuration: number
  styleAndLayoutStart: number
  scripts: Array<{ sourceURL: string; sourceFunctionName: string; invoker: string; duration: number; forcedStyleAndLayoutDuration: number }>
}

/** Inspect actual Host structure and buffered long frames, without CDP or a panel. */
export function installRuntimeDiagnostics(publish: (value: RuntimeDiagnostics) => void): () => void {
  const longFrames: RuntimeDiagnostics['longFrames'] = []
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
    publish({ at: Date.now(), flows, longFrames: [...longFrames] })
  }
  const schedule = (): void => { timer ??= setTimeout(upload, 250) }
  let observer: PerformanceObserver | undefined
  if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
    observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries() as LongFrame[]) {
        longFrames.push({ at: entry.startTime, duration: entry.duration, blocking: entry.blockingDuration,
          layout: entry.styleAndLayoutStart > 0 ? Math.max(0, entry.startTime + entry.duration - entry.styleAndLayoutStart) : 0,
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
  return () => { observer?.disconnect(); clearTimeout(timer) }
}
