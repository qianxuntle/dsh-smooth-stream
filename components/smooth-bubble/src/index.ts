import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import Schema from '@deepseek-ai/schemastery'
import { registerSettingsChannel } from '../../../shared/settings-channel.ts'
import { BUBBLE_CHANNEL, BUBBLE_ENTRY_ID, DEFAULT_BUBBLE_SETTINGS, isBubbleSettings, resolveBubbleSettings, type BubbleSettings } from './settings.ts'
import { parseBubblePerformance, type BubblePerformanceReport } from './performance.ts'
import { parseRuntimeDiagnostics, type RuntimeDiagnostics } from './runtime-diagnostics.ts'

export const name = 'dsh-smooth-bubble'
export type Config = BubbleSettings & { diagnosticsEnabled?: boolean }
function volatileField<Input, Output>(schema: Schema<Input, Output>): Schema<Input, Output> {
  return (schema as unknown as { extra(key: string, value: unknown): Schema<Input, Output> }).extra('volatile', true)
}
export const Config: Schema<Config> = Schema.object({
  diagnosticsEnabled: volatileField(Schema.boolean().default(false)),
  motionPreference: volatileField(Schema.union([
    Schema.const('auto'), Schema.const('force-smooth'), Schema.const('force-reduced'),
  ] as const).default(DEFAULT_BUBBLE_SETTINGS.motionPreference)),
})

interface SettingsForm {
  ns: string
  revision?: unknown
  value?: unknown
}

interface SettingsService {
  writable?: boolean
  describe(): SettingsForm[]
  update(ns: string, patch: BubbleSettings, revision?: unknown): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    smoothBubbleDiagnostics: {
      snapshot(): { enabled: boolean; reports: Array<BubblePerformanceReport & { receivedAt: number }>; runtime?: RuntimeDiagnostics }
    }
  }
}

export function apply(ctx: Context, config: Config): void {
  ctx.inject(['settings', 'webServer'], scope => {
    const settings = scope.get('settings') as unknown as SettingsService
    const form = (): SettingsForm | undefined => settings.describe?.().find(entry => entry.ns === BUBBLE_ENTRY_ID)
    const reports: Array<BubblePerformanceReport & { receivedAt: number }> = []
    let runtime: RuntimeDiagnostics | undefined
    const diagnosticsEnabled = (): boolean => {
      const value = form()?.value as { diagnosticsEnabled?: boolean } | undefined
      return value?.diagnosticsEnabled ?? config.diagnosticsEnabled ?? false
    }
    const performanceSnapshot = () => ({
      enabled: diagnosticsEnabled(),
      reports: diagnosticsEnabled() ? reports.map(report => ({
        ...report, frameMs: [...report.frameMs], longTaskMs: [...report.longTaskMs],
        ...(report.callbackFrameMs === undefined ? {} : { callbackFrameMs: [...report.callbackFrameMs] }),
      })) : [],
      ...(diagnosticsEnabled() && runtime !== undefined ? { runtime } : {}),
    })
    scope.provide('smoothBubbleDiagnostics', { snapshot: performanceSnapshot })
    const view = () => {
      const current = form()
      const value = current?.value
      return {
        settings: resolveBubbleSettings({
          ...resolveBubbleSettings(config),
          ...(typeof value === 'object' && value !== null ? value : {}),
        }),
        writable: settings.writable !== false && current !== undefined,
        diagnosticsEnabled: diagnosticsEnabled(),
      }
    }
    const handler: ConnectionRpcHandler = async (method, payload) => {
      if (method === 'read') return { ok: true, value: view() }
      if (method === 'performance.read') return { ok: true, value: performanceSnapshot() }
      if (method === 'runtime.write') {
        const parsed = parseRuntimeDiagnostics(payload)
        if (!diagnosticsEnabled() || parsed === undefined) return { ok: false, error: { code: 'settings-rejected', message: 'Invalid runtime diagnostics', details: { ns: BUBBLE_ENTRY_ID } } }
        runtime = parsed
        return { ok: true, value: { recorded: true } }
      }
      if (method === 'performance.write') {
        const report = parseBubblePerformance(payload)
        if (!diagnosticsEnabled() || report === undefined) {
          return { ok: false, error: { code: 'settings-rejected', message: 'Send timing collection is disabled or malformed', details: { ns: BUBBLE_ENTRY_ID } } }
        }
        reports.push({ ...report, receivedAt: Date.now() })
        if (reports.length > 20) reports.shift()
        return { ok: true, value: { recorded: true } }
      }
      if (method !== 'write' || !isBubbleSettings(payload)) {
        return { ok: false, error: { code: 'settings-rejected', message: 'Invalid smooth-bubble settings', details: { ns: BUBBLE_ENTRY_ID } } }
      }
      const current = form()
      if (settings.writable === false || current === undefined) {
        return { ok: false, error: { code: 'settings-rejected', message: 'Smooth-bubble settings are read-only', details: { ns: BUBBLE_ENTRY_ID } } }
      }
      try {
        await settings.update(BUBBLE_ENTRY_ID, { motionPreference: payload.motionPreference }, current.revision)
        return { ok: true, value: view() }
      } catch (error) {
        return { ok: false, error: { code: 'settings-rejected', message: error instanceof Error ? error.message : String(error), details: { ns: BUBBLE_ENTRY_ID } } }
      }
    }
    registerSettingsChannel(scope, BUBBLE_CHANNEL, handler)
  })
}
