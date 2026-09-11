/** Shared wire vocabulary for the plugin-owned settings RPC channel. */

/**
 * The kernel's shared RPC channel. Every endpoint below is served as an exact
 * Fetch route under it (`/api/smooth-stream/<endpoint>`), which the browser
 * reaches through `connection.rpc.call('/api', ...)`.
 *
 * A plugin-owned *prefix* channel used to be registered with
 * `connection.rpc.handle()`. That registry mounts its route on the Connection
 * provider's own context rather than the caller's, so a third-party prefix
 * never appears on the served origin: the browser's read falls through to the
 * static handler with a 405 and the configuration card reports the settings
 * surface as unavailable.
 */
export const STREAM_SETTINGS_RPC_CHANNEL = '/api'

/** Endpoints accepted by {@link STREAM_SETTINGS_RPC_CHANNEL}, namespaced by owner. */
export const STREAM_SETTINGS_RPC = {
  read: 'smooth-stream/settings.read',
  write: 'smooth-stream/settings.write',
  debugRead: 'smooth-stream/debug.read',
  debugWrite: 'smooth-stream/debug.write',
  upgrade: 'smooth-stream/plugin.upgrade',
} as const

/** How the active profile supplied this plugin. */
export type StreamInstallationKind = 'npm' | 'development' | 'unmanaged'

/** Redacted, plugin-owned configuration state returned to the browser. */
export interface StreamSettingsView {
  /** Version of the package currently running in the Host process. */
  version: string
  /** Source class of this package in the active profile. */
  installation: StreamInstallationKind
  /** Whether the Host settings provider permits a write. */
  writable: boolean
  /** Whether smooth-stream currently owns conversation rendering. */
  enabled: boolean
  /** Whether smooth-stream also owns conversation bottom-follow. */
  controlScroll: boolean
  /** How the reveal honors the OS reduced-motion preference. */
  motionPreference: import('./settings.ts').StreamMotionPreference
  /** Current resolved preference. */
  thinkAutoExpand: boolean
  /** Whether new answer/thinking text fades into its original color. */
  logarithmicFade: boolean
  /** Whether a fixed npm update command is safe to offer. */
  canUpgrade: boolean
}

/** Debug-only settings returned by the diagnostics RPC. */
export interface StreamDebugSettingsView {
  debugEnabled: boolean
  tuning: import('./settings.ts').StreamDebugTuning
}

/** Successful package update acknowledgement; loading the new code needs a restart. */
export interface StreamUpgradeView {
  restartRequired: true
}
