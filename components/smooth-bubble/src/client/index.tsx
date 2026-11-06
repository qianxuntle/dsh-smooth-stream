import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { BUBBLE_CHANNEL, DEFAULT_BUBBLE_SETTINGS, type BubbleSettings } from '../settings.ts'
import type { BubblePerformanceReport } from '../performance.ts'
import { installSmoothMessageSend } from './smoothMessageSend.ts'
import { createBubbleSettingsApi, BubbleSettingsController } from './settingsController.ts'
import { BubbleSettingsPage, en, zh } from './SettingsPage.tsx'
import { installRuntimeDiagnostics } from './runtimeDiagnostics.ts'

export const inject = ['slots']

interface RowSlots {
  inject(name: string, register: () => unknown): unknown
  register(options: Record<string, unknown>, component: unknown): unknown
}

export function apply(ctx: ClientContext): void {
  let preferences: BubbleSettings = DEFAULT_BUBBLE_SETTINGS
  let diagnosticsEnabled = false
  let publishPerformance: ((report: BubblePerformanceReport) => void) | undefined
  const listeners = new Set<() => void>()
  ctx.effect(() => installSmoothMessageSend({
    motionPreference: () => preferences.motionPreference,
    diagnosticsEnabled: () => diagnosticsEnabled,
    onPerformanceReport: report => publishPerformance?.(report),
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }), 'dsh-smooth-bubble: message send')

  ctx.inject(['slots', 'locale', 'connection'], scope => {
    const connection = scope.get('connection') as unknown as ConnectionHandle
    publishPerformance = report => {
      // One small upload after the send settles; nothing is sent per frame.
      void connection.rpc.call(BUBBLE_CHANNEL, 'performance.write', report).catch(() => {})
    }
    const controller = new BubbleSettingsController(createBubbleSettingsApi(connection))
    let stopRuntimeDiagnostics: (() => void) | undefined
    const unsubscribe = controller.subscribe(() => {
      const state = controller.getSnapshot()
      diagnosticsEnabled = state.status === 'ready' && state.diagnosticsEnabled === true
      if (diagnosticsEnabled && stopRuntimeDiagnostics === undefined) {
        stopRuntimeDiagnostics = installRuntimeDiagnostics(value => {
          void connection.rpc.call(BUBBLE_CHANNEL, 'runtime.write', value).catch(() => {})
        })
      } else if (!diagnosticsEnabled && stopRuntimeDiagnostics !== undefined) {
        stopRuntimeDiagnostics()
        stopRuntimeDiagnostics = undefined
      }
      if (state.status !== 'ready' || state.settings.motionPreference === preferences.motionPreference) return
      preferences = state.settings
      for (const listener of listeners) listener()
    })
    scope.effect(() => scope.locale.register('settings.smoothBubble', { en, zh }), 'dsh-smooth-bubble: settings locale')
    const slots = scope.slots as unknown as RowSlots
    slots.inject('plugins.row.config', () => slots.register({
      name: 'plugins.row.config',
      key: 'dsh-smooth-stream#smooth-bubble',
      locale: 'settings.smoothBubble',
      inject: () => ({ controller }),
    }, BubbleSettingsPage))
    void controller.load()
    return () => {
      diagnosticsEnabled = false
      publishPerformance = undefined
      stopRuntimeDiagnostics?.()
      unsubscribe()
      controller.stop()
    }
  })
}
