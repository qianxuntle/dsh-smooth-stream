import { createElement, useSyncExternalStore, type ComponentType } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: the connection Context merge and the plugins section's SlotMap
// entry ('settings.plugin.item').
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-plugins/client'
import type { ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConfigFormScope } from './smooth-stream-config-form.ts'
import { TypewriterAssistantNodeView } from './TypewriterAssistantNodeView.tsx'
import { wrapFollowNodeView, type FollowWrapProps } from './TypewriterToolNodeView.tsx'
import { SmoothStreamCard } from './SmoothStreamCard.tsx'
import { SmoothStreamCardController } from './smooth-stream-card-controller.ts'
import { createSmoothStreamSettingsApi } from './smooth-stream-settings-api.ts'
import { createConfigFormSettingsApi } from './smooth-stream-config-form.ts'
import { DebugPanel } from './DebugPanel.tsx'
import { debugRuntime } from './debugRuntime.ts'
import { NS as SETTINGS_NS, CHAT_NS, en, zh, chatEn, chatZh } from './locales.ts'
import { DEFAULT_STREAM_CONFIG, STREAM_BOOT_GLOBAL, type StreamConfig } from '../config.ts'
import {
  DEFAULT_STREAM_PREFERENCES,
  DEFAULT_STREAM_SETTINGS,
  STREAM_CONFIG_ENTRY_ID,
  STREAM_SETTINGS_NS,
  readPreferences,
  type StreamPreferences,
  type StreamSettings,
} from '../settings.ts'
import { installSmoothInputCursor } from './smoothInputCursor.ts'
import { installSmoothMessageSend } from './smoothMessageSend.ts'
import { installTableHoverStability } from './tableHoverStability.ts'

/**
 * Cordis services required by the browser half. Only `slots` is load-bearing
 * for the stream itself; locale and Connection power the configuration card
 * and are wired through `ctx.inject` below so a deployment without them still
 * streams with defaults.
 */
export const inject = ['slots']

/**
 * Host settings document projection (DSH >= 0.1.5). Declared here because the
 * pinned settings package this bundle is type-checked against predates the
 * service; the augmentation merges with the running kernel's own declaration
 * when that one is present. `ctx.inject(['configForms'], ...)` keeps the
 * lookup optional, so an older kernel simply never enters that branch.
 */
declare module '@deepseek-ai/cordis' {
  interface Context {
    configForms: {
      /** @param entryId - profile entry id, which is also the settings namespace. */
      get(entryId: string): unknown
    }
  }
}

type AssistantProps = ChatNodeViewProps<'assistant-step'>

const STREAM_MODES: readonly string[] = ['typewriter', 'teleprompter']
const STREAM_PRESETS: readonly string[] = ['realtime', 'balanced', 'silky']

/**
 * The assistant renderer owns its own character queue and conversation
 * follower, so wrapping it again would create two scroll owners. Human input
 * stays immediate; every Agent-owned output renderer goes through the same
 * generic follow boundary. This is deliberately keyed by the owner that
 * provides the renderer, not by individual tool names, so new Context,
 * Command, and Tool rows are covered automatically.
 *
 * Host chrome and controllers are excluded on a different rule: `turn-process`
 * (the completed-turn process summary control) and `turn-tail` (the turn usage
 * footer) are not Agent output. The Host renders them as bare controls and
 * flips their visibility itself, so wrapping them has three measured costs and
 * no benefit:
 *
 * 1. The wrapper element defeats ChatView's `.flowItem:empty { display: none }`
 *    rule. A `turn-process` renderer returns null whenever the Host's fold is
 *    unavailable (e.g. `processWindowReady === false`), and that null render is
 *    exactly what the `:empty` rule exists to erase; with a wrapper the row
 *    stays in flow and still consumes the 16px column gap, painting an empty
 *    band where the fold control should be.
 * 2. The summary label (`N tool calls · M messages`) is not streamed model
 *    text, so pushing it through the character-reveal engine is wrong by
 *    construction.
 * 3. The row would inherit the generic entrance animation (opacity + clip-path)
 *    on a row the Host may mount and hide inside a single commit.
 */
const SKIP_WRAP = new Set([
  'assistant-step',
  'user',
  'steering',
  'command-input',
  'turn-process',
  'turn-tail',
])

/** React function/class or an exotic component such as memo/forwardRef/lazy. */
function isWrappableComponent(value: unknown): value is ComponentType<FollowWrapProps> {
  return typeof value === 'function'
    || (value !== null && typeof value === 'object' && '$$typeof' in value)
}

/**
 * Read the Host-bridged boot config. The inline script is produced by this
 * plugin's Host half from a schema-validated value, so only the structural
 * guarantees that could break between the two halves are re-checked: the
 * global is absent when the client runs without its Host entry (defaults
 * apply), and any present-but-malformed value fails loudly instead of
 * rendering a half-configured view.
 *
 * The live preferences ride the same payload on Host halves that carry them;
 * an older Host half omits them and the shared defaults stand until the
 * settings document answers.
 * @returns The resolved configuration, and the preferences it carried.
 */
function readBootConfig(): {
  config: StreamConfig
  preferences: StreamPreferences
  version: string
} {
  const raw = (globalThis as Record<string, unknown>)[STREAM_BOOT_GLOBAL]
  if (raw === undefined) {
    console.info('[dsh-smooth-stream] no host config bridge; using defaults')
    return {
      config: DEFAULT_STREAM_CONFIG,
      preferences: DEFAULT_STREAM_PREFERENCES,
      version: '',
    }
  }
  if (
    typeof raw !== 'object' || raw === null
    || !STREAM_MODES.includes((raw as StreamConfig).mode)
    || !STREAM_PRESETS.includes((raw as StreamConfig).preset)
    || typeof (raw as StreamConfig).revealCharsPerSec !== 'number'
    || typeof (raw as StreamConfig).scrollSpeedPxPerSec !== 'number'
    || typeof (raw as StreamConfig).maxScrollSpeedPxPerSec !== 'number'
  ) {
    throw new Error(`[dsh-smooth-stream] malformed ${STREAM_BOOT_GLOBAL} boot global: ${JSON.stringify(raw)}`)
  }
  const version = (raw as { version?: unknown }).version
  return {
    config: raw as StreamConfig,
    preferences: readPreferences(raw as Record<string, unknown>),
    version: typeof version === 'string' ? version : '',
  }
}

/**
 * Wrap every Agent-owned keyed Chat row except the assistant renderer in
 * place. A second
 * register with the same `children` table throws because the child slot is
 * already declared, and only the winning entry receives `renderSlot`;
 * swapping `entry.component` keeps the original children, locale, and inject
 * seats. `assistant-step` is replaced below so text and Think use the
 * typewriter reveal. The wrapper owns only the shared layout-growth/follow
 * lifecycle; the Harness keeps each renderer's controls, disclosures, and
 * cards intact.
 * @param ctx - Browser context carrying the slot registry.
 * @returns Restorer that puts the original components back.
 */
function wrapAgentChatRows(
  ctx: ClientContext,
  useControlScroll: () => boolean,
): () => void {
  const restores: Array<() => void> = []
  const wrapped = new WeakSet<object>()

  const wrapAll = (): void => {
    for (const entry of ctx.slots.entries('conversation.chat.node')) {
      const key = entry.options.key
      if (key === undefined || SKIP_WRAP.has(key)) continue
      const current = entry.component
      if (!isWrappableComponent(current) || wrapped.has(current)) continue
      const inner = current as ComponentType<FollowWrapProps>
      const next = wrapFollowNodeView(inner, useControlScroll)
      wrapped.add(next)
      entry.component = next
      restores.push(() => {
        if (entry.component === next) entry.component = inner
      })
    }
  }

  wrapAll()
  const off = ctx.on('slots/changed', (key: string) => {
    if (key === 'conversation.chat.node') wrapAll()
  })
  return () => {
    off()
    for (const restore of restores) restore()
  }
}

/**
 * A live settings cell shared by the renderer lifecycle and React views. It
 * starts on the shared defaults and follows the plugin-owned controller once
 * the optional settings services arrive.
 */
class SettingsCell {
  private readonly listeners = new Set<() => void>()
  private card: SmoothStreamCardController | undefined
  private value: StreamSettings
  private pending = false

  /**
   * @param preferences - Preferences the boot bridge already resolved, so the
   * first frames honor a configured switch instead of the shared defaults.
   */
  constructor(preferences: StreamPreferences = DEFAULT_STREAM_PREFERENCES) {
    this.value = { ...DEFAULT_STREAM_SETTINGS, ...preferences }
  }

  /** Re-point the cell at the plugin-owned settings controller. */
  attach(card: SmoothStreamCardController): () => void {
    this.card = card
    this.refresh()
    const unsubscribe = card.subscribe(() => { this.refresh() })
    return () => {
      unsubscribe()
      if (this.card !== card) return
      this.card = undefined
      this.refresh()
    }
  }

  private read(): StreamSettings {
    const snapshot = this.card?.getSnapshot()
    if (snapshot === undefined || snapshot.status !== 'ready') return this.value
    return this.card?.values() ?? this.value
  }

  private refresh(): void {
    const next = this.read()
    const pending = this.card?.getSnapshot().status === 'loading'
    if (
      pending === this.pending
      && next.enabled === this.value.enabled
      && next.controlScroll === this.value.controlScroll
      && next.motionPreference === this.value.motionPreference
      && next.thinkAutoExpand === this.value.thinkAutoExpand
      && next.logarithmicFade === this.value.logarithmicFade
      && next.debugEnabled === this.value.debugEnabled
      && next.debugTuning === this.value.debugTuning
    ) return
    this.pending = pending
    this.value = next
    for (const listener of this.listeners) listener()
  }

  /** False while an available settings service is resolving its authority. */
  takeoverEnabled(): boolean {
    return !this.pending && this.value.enabled
  }

  readonly getSnapshot = (): StreamSettings => this.value

  readonly subscribe = (listener: () => void): () => void => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

/**
 * Register the typewriter renderer after the conversation package declares the
 * keyed Chat node seat. A lower priority shadows the built-in assistant row;
 * every other keyed renderer is wrapped in place so Context, commands, Tool
 * cards, retries, and workflow runs share one extensible follow boundary. The
 * Host-bridged configuration
 * selects the render direction, smoothing preset, and glide speed; the
 * plugin-owned settings RPC supplies the live auto-expand preference when the
 * settings surface is composed.
 * @param ctx - Browser context carrying the shared slot registry.
 */
export function apply(ctx: ClientContext): void {
  const boot = readBootConfig()
  const config = boot.config
  const settings = new SettingsCell(boot.preferences)
  const useControlScroll = (): boolean => useSyncExternalStore(
    settings.subscribe,
    () => settings.getSnapshot().controlScroll,
    () => settings.getSnapshot().controlScroll,
  )

  ctx.effect(installSmoothInputCursor, 'dsh-smooth-stream: smooth input cursor')
  ctx.effect(
    () => installSmoothMessageSend({
      enabled: () => settings.getSnapshot().enabled,
      motionPreference: () => settings.getSnapshot().motionPreference,
      subscribe: settings.subscribe,
    }),
    'dsh-smooth-stream: smooth message send',
  )
  ctx.effect(installTableHoverStability, 'dsh-smooth-stream: stable table hover geometry')

  /**
   * Layered `t` for the assistant renderer.
   *
   * The renderer's keys have no single owner: `conversation` owns the
   * `image.*` family in every Harness version, `chat` (0.1.5+) owns
   * `message.think`, and three `message.*` keys MOVED from `conversation` to
   * `chat` between the version this package pins and the current one. Binding
   * the slot to either namespace alone degrades a real slice of the UI to raw
   * keys, which is the defect this replaces.
   *
   * The order is deliberate: `conversation` first, so the pinned Harness keeps
   * resolving the keys it still owns there; then `chat` for what moved or is
   * new; then this plugin's own namespace for keys no Harness version
   * provides. A namespace that is not registered returns its key unchanged
   * (`LocaleRuntime.bind` does not throw), so an older Harness without `chat`
   * falls straight through.
   *
   * The reference is built once and held stable: the seat feeds a memoized
   * renderer, and a fresh identity per render would defeat that memoization.
   * Until the locale service arrives the seat's own binding stays in use.
   */
  let assistantT: AssistantProps['t'] | undefined

  // Locale routing belongs to the renderer lifecycle, not to the optional
  // Connection-backed settings card. Keeping this injection independent means
  // a deployment can stream localized replies without Connection, and a
  // transient disconnect cannot dispose the renderer's fallback dictionary.
  ctx.inject(['locale'], (localeCtx) => {
    localeCtx.effect(
      () => localeCtx.locale.register(CHAT_NS, { zh: chatZh, en: chatEn }),
      'dsh-smooth-stream: conversation fallback dictionary',
    )
    const conversationT = localeCtx.locale.bind('conversation')
    const chatT = localeCtx.locale.bind('chat') as (key: string, params?: Record<string, unknown>) => string
    const fallbackT = localeCtx.locale.bind(CHAT_NS) as (key: string, params?: Record<string, unknown>) => string
    const merged = (key: string, params?: Record<string, unknown>): string => {
      const primary = (conversationT as (k: string, p?: unknown) => string)(key, params)
      if (primary !== key) return primary
      const secondary = chatT(key, params)
      if (secondary !== key) return secondary
      return fallbackT(key, params)
    }
    const bound = merged as unknown as AssistantProps['t']
    assistantT = bound
    return () => {
      if (assistantT === bound) assistantT = undefined
    }
  })

  /**
   * Wire one settings source into the live preference cell and the diagnostics
   * bridge. Exactly one source is live per page: the Config projection
   * (DSH >= 0.1.5) or the plugin's own RPC channel (≤ 0.1.4).
   * @param slotCtx - Context carrying the slot registry and locale.
   * @param card - The staged controller over that source.
   * @returns Disposer releasing the cell, the diagnostics bridge, and the controller.
   */
  const mountSettingsCard = (
    slotCtx: ClientContext,
    card: SmoothStreamCardController,
  ): (() => void) => {
    const detachSettings = settings.attach(card)
    const syncDebug = (): void => {
      const snapshot = card.getSnapshot()
      debugRuntime.syncSettings({
        available: snapshot.debugAvailable,
        enabled: snapshot.debugEnabled,
        writable: snapshot.writable && !snapshot.saving,
        dirty: snapshot.dirty,
        status: snapshot.status,
        tuning: snapshot.debugTuning,
      })
    }
    const detachBinding = debugRuntime.bindSettings({
      edit: patch => { card.inject().edit(patch) },
      save: () => { card.inject().save() },
      discard: () => { card.inject().discard() },
    })
    const detachDebug = card.subscribe(syncDebug)
    syncDebug()
    card.start()
    slotCtx.effect(
      () => slotCtx.locale.register(SETTINGS_NS, { zh, en }),
      'dsh-smooth-stream: settings dictionaries',
    )
    const detachPanel = slotCtx.slots.inject('conversation.session.header.utilities', () => slotCtx.slots.register({
      name: 'conversation.session.header.utilities',
      id: 'smooth-stream-debug',
      order: 40,
      locale: SETTINGS_NS,
      inject: () => debugRuntime.panelFace(),
    }, DebugPanel))
    return () => {
      detachPanel()
      card.stop()
      detachDebug()
      detachSettings()
      detachBinding()
    }
  }

  // One settings surface per generation, and the kernel picks it — by waiting,
  // never by guessing. Each generation is identified by something that ONLY it
  // has, and each branch waits for its own marker for as long as the client
  // graph takes:
  //
  //  * DSH >= 0.1.5 provides `configForms`: this entry's volatile Config is
  //    served as a settings document, and the Plugins page hosts the entry's
  //    own page (`plugins.item`, id = the settings namespace).
  //  * ≤ 0.1.4 declares the `settings.plugin.item` list this plugin's legacy
  //    card registers into, and has no Config projection at all.
  //
  // Asking "is it here yet?" once from either side is what broke: the service
  // and this half are not ordered against each other, so a snapshot check
  // committed to the retired RPC surface on a kernel that mounts the modern one
  // a moment later — the card vanished and the settings read hit a route that
  // generation no longer serves.
  ctx.inject(['slots', 'locale', 'configForms'], (formCtx) => {
    const card = new SmoothStreamCardController(createConfigFormSettingsApi(
      formCtx.configForms.get(STREAM_CONFIG_ENTRY_ID) as unknown as ConfigFormScope,
      { version: boot.version, installation: 'unmanaged' },
    ))
    const detachCard = mountSettingsCard(formCtx, card)
    // The bundle's own row on the Plugins page gains a Configure control that
    // opens this entry's page, keyed by `<package name>#<patch row id>` — the
    // same seat harness-proxy uses. The official-style `plugins.item` card
    // would put the entry in the Official group instead, where users managing
    // the installed bundle from its own page never find it.
    const unregisterRow = formCtx.slots.inject('plugins.row.config', () => formCtx.slots.register({
      name: 'plugins.row.config',
      key: 'dsh-smooth-stream#smooth-stream',
      locale: SETTINGS_NS,
      inject: () => card.inject(),
    } as never, SmoothStreamCard))
    return () => {
      unregisterRow()
      detachCard()
    }
  })

  ctx.inject(['slots', 'locale', 'connection'], (settingsCtx) => {
    let detachCard: (() => void) | undefined
    // The old list is the marker: a kernel without the Config projection
    // declares it during startup, and a kernel with one never does — so this
    // branch mounts nothing at all on the generation that has a served
    // document, and needs no clock to know that.
    settingsCtx.slots.inject('settings.plugin.item', () => {
      if (settingsCtx.get('configForms') !== undefined) return () => {}
      const card = new SmoothStreamCardController(
        // The shared Context augmentation also carries the Host-side Connection
        // shape. This browser entry runs after the client provider installs its
        // handle, so narrow through unknown to its client contract here.
        createSmoothStreamSettingsApi(settingsCtx.get('connection') as unknown as ConnectionHandle),
      )
      detachCard = mountSettingsCard(settingsCtx, card)
      return settingsCtx.slots.register({
        name: 'settings.plugin.item',
        id: 'smooth-stream',
        key: STREAM_SETTINGS_NS,
        order: 30,
        locale: SETTINGS_NS,
        inject: () => card.inject(),
      // Older Harness declares this slot as a list (`id`); newer Harness uses a
      // keyed slot filtered by the Host settings namespace (`key`).
      } as never, SmoothStreamCard)
    })
    return () => { detachCard?.() }
  })

  const configured = function StreamConfiguredView(props: AssistantProps) {
    const preferences = useSyncExternalStore(
      settings.subscribe,
      settings.getSnapshot,
      settings.getSnapshot,
    )
    return createElement(TypewriterAssistantNodeView, {
      ...props,
      // Override the seat's single-namespace binding with the layered lookup
      // described above. Falls back to the seat's own binding only if the
      // locale service never arrived (renderer then receives the prop it
      // already had).
      ...(assistantT === undefined ? {} : { t: assistantT }),
      mode: config.mode,
      preset: config.preset,
      revealCharsPerSec: config.revealCharsPerSec,
      scrollSpeedPxPerSec: config.scrollSpeedPxPerSec,
      maxScrollSpeedPxPerSec: config.maxScrollSpeedPxPerSec,
      thinkAutoExpand: preferences.thinkAutoExpand,
      logarithmicFade: preferences.logarithmicFade,
      controlScroll: preferences.controlScroll,
      motionPreference: preferences.motionPreference,
    })
  }
  ctx.slots.inject('conversation.chat.node', () => {
    // Deferred by a microtask: the Harness split-chat client mutates the slot
    // map while inject callbacks are still running, and a synchronous
    // register() from inside the callback re-enters the host's slot iteration.
    let active = true
    let cleanup = (): void => {}
    queueMicrotask(() => {
      if (!active) return
      let releaseTakeover: (() => void) | undefined

      const syncTakeover = (): void => {
        if (!settings.takeoverEnabled()) {
          releaseTakeover?.()
          releaseTakeover = undefined
          return
        }
        if (releaseTakeover !== undefined) return
        const unwrap = wrapAgentChatRows(ctx, useControlScroll)
        const unshadow = ctx.slots.register({
          name: 'conversation.chat.node',
          key: 'assistant-step',
          priority: -100,
          // `chat` on the split-chat Harness this build is type-checked against:
          // `assistant-step` is owned by the `chat` package there, and the slot
          // type binds the renderer's `t` to that namespace. Upstream's
          // `conversation` is the namespace the pinned Harness registers, so the
          // layered `t` built above is what keeps `image.*` and the plugin's own
          // keys resolving; it is handed to the renderer as a prop and wins over
          // this seat-level binding.
          locale: 'chat',
          registrant: 'dsh-smooth-stream',
        }, configured)
        releaseTakeover = () => {
          // Stop observing slot changes before the shadow entry is removed.
          unwrap()
          unshadow()
        }
      }

      const unsubscribe = settings.subscribe(syncTakeover)
      syncTakeover()
      cleanup = () => {
        unsubscribe()
        releaseTakeover?.()
      }
    })
    return () => {
      active = false
      cleanup()
    }
  })
}
