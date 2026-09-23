/**
 * Browser adapter for the Host Config-projection settings surface.
 *
 * DSH >= 0.1.5 dropped the registering settings service this plugin's RPC
 * channel was built on and projects each entry's `volatile()` Config into a
 * served document instead: `ctx.configForms.get(entryId)` reads the accepted
 * section and writes it back through revision-fenced path edits. This adapter
 * presents that document through the same {@link SmoothStreamSettingsApi} the
 * card and the streaming preference cell already consume, so the staged
 * save/discard behaviour is unchanged and the transport is the only difference.
 *
 * The diagnostics surface is deliberately absent: its tuning block is a nested
 * object this document does not carry, so `readDebug` reports the surface as
 * unavailable and the card hides those controls instead of offering writes
 * nothing would accept.
 */

import {
  STREAM_PREFERENCE_KEYS,
  readPreferences,
} from '../settings.ts'
import type {
  StreamDebugSettingsView,
  StreamInstallationKind,
  StreamSettingsView,
} from '../settings-api.ts'
import type { SmoothStreamSettingsApi } from './smooth-stream-settings-api.ts'

/** One field edit the shared configuration form accepts. */
export interface ConfigFormPathOp {
  op: 'set'
  path: readonly string[]
  value: unknown
}

/** The `configForms` snapshot this adapter reads. */
export interface ConfigFormScopeSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: Record<string, unknown> | undefined
  writable: boolean
  revision: number | undefined
}

/** The one form operation this adapter needs. */
export interface ConfigFormScope {
  getSnapshot(): ConfigFormScopeSnapshot
  subscribe(listener: () => void): () => void
  mutate(ops: readonly ConfigFormPathOp[], expectedRevision?: number): Promise<boolean>
}

/** Static facts the boot bridge carries, since the document does not. */
export interface ConfigFormSettingsInfo {
  version: string
  installation: StreamInstallationKind
}

/**
 * Wait for one form read, resolving when the document stops loading.
 * @param scope - The entry's form.
 * @returns The first settled snapshot.
 */
function settledSnapshot(scope: ConfigFormScope): Promise<ConfigFormScopeSnapshot> {
  const current = scope.getSnapshot()
  if (current.status !== 'loading') return Promise.resolve(current)
  return new Promise(resolve => {
    const unsubscribe = scope.subscribe(() => {
      if (scope.getSnapshot().status === 'loading') return
      unsubscribe()
      resolve(scope.getSnapshot())
    })
  })
}

/**
 * Build the settings API over one entry's Config document.
 * @param scope - The entry's form, from `ctx.configForms.get(entryId)`.
 * @param info - Static package facts for the card's version label.
 * @returns The settings facade, plus a subscription that reports every accepted
 * document change so live callers can follow an edit made elsewhere.
 */
export function createConfigFormSettingsApi(
  scope: ConfigFormScope,
  info: ConfigFormSettingsInfo,
): SmoothStreamSettingsApi & { subscribe(listener: () => void): () => void } {
  const view = (snapshot: ConfigFormScopeSnapshot): StreamSettingsView => {
    const section = snapshot.value
    return {
      version: info.version,
      installation: info.installation,
      writable: snapshot.writable,
      ...readPreferences(section),
      // The profile's package update belongs to the Host plugin manager on this
      // generation; this page never offers an install the browser cannot run.
      canUpgrade: false,
    }
  }

  /** The accepted section, or a rejection when the Host serves nothing. */
  const readSection = async (): Promise<ConfigFormScopeSnapshot> => {
    const snapshot = await settledSnapshot(scope)
    if (snapshot.status !== 'ready') {
      throw new Error('dsh-smooth-stream: the Host does not serve this entry\'s settings')
    }
    return snapshot
  }

  return {
    async read(): Promise<StreamSettingsView> {
      return view(await readSection())
    },
    async write(settings): Promise<StreamSettingsView> {
      const snapshot = await readSection()
      if (!snapshot.writable) throw new Error('dsh-smooth-stream: settings are read-only')
      const ops: ConfigFormPathOp[] = []
      for (const key of STREAM_PREFERENCE_KEYS) {
        ops.push({ op: 'set', path: [key], value: settings[key] })
      }
      if (!await scope.mutate(ops, snapshot.revision)) {
        throw new Error('dsh-smooth-stream: the Host refused the settings write')
      }
      return view(scope.getSnapshot())
    },
    async readDebug(): Promise<StreamDebugSettingsView> {
      // The diagnostics block is a nested object this document does not carry.
      throw new Error('dsh-smooth-stream: diagnostics live on the legacy settings surface')
    },
    async writeDebug(): Promise<StreamDebugSettingsView> {
      throw new Error('dsh-smooth-stream: diagnostics live on the legacy settings surface')
    },
    async upgrade(): Promise<{ restartRequired: true }> {
      throw new Error('dsh-smooth-stream: the Host plugin manager owns package updates')
    },
    subscribe(listener: () => void): () => void {
      return scope.subscribe(listener)
    },
  }
}
