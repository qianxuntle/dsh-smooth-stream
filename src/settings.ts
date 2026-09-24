/**
 * User-owned settings for the smooth-stream plugin, exposed to the Host
 * settings service and edited from the Web Settings "plugin configuration"
 * page. This is the runtime-editable complement to {@link StreamConfig}: that
 * contract is composed at load and bridged once through the boot global, while
 * these preferences live in the durable user-settings document and take effect
 * live.
 */

/** Settings namespace registered by the Host and served through the plugin RPC. */
export const STREAM_SETTINGS_NS = 'smooth-stream'

/**
 * Profile entry whose Config carries the live preferences on the generations
 * where settings are a Config projection (DSH >= 0.1.5). The value is the
 * bundle patch's own insert id, which is also the settings namespace the
 * Plugins page addresses and the id its `plugins.row.config` form is looked
 * up by.
 */
export const STREAM_CONFIG_ENTRY_ID = 'smooth-stream'

/**
 * Preferences a user edits live through the Host settings document. On the
 * Config-projection generation these are `volatile()` Config fields of
 * {@link STREAM_CONFIG_ENTRY_ID}: the Host serves them to the browser, persists
 * a write through the active profile's Cordis patch, and fences it by revision.
 */
export type StreamPreferenceKey =
  | 'enabled'
  | 'controlScroll'
  | 'motionPreference'
  | 'thinkAutoExpand'
  | 'logarithmicFade'

/** Every live preference, in the order a settings page renders them. */
export const STREAM_PREFERENCE_KEYS: readonly StreamPreferenceKey[] = [
  'enabled',
  'controlScroll',
  'motionPreference',
  'thinkAutoExpand',
  'logarithmicFade',
]

/** The live preferences alone, as the Config projection carries them. */
export type StreamPreferences = Pick<StreamSettings, StreamPreferenceKey>

/**
 * Project a settings section onto the live preferences.
 *
 * The document is authored by the Host schema, so a field that does not hold
 * what this generation expects means a version mismatch rather than user
 * input: each field falls back to its own shared default and the plugin stays
 * usable instead of rendering a half-configured stream.
 * @param section - raw section value, or undefined before the first read.
 * @returns Every preference, each defaulted independently.
 */
export function readPreferences(
  section: Record<string, unknown> | undefined,
): StreamPreferences {
  const boolean = (key: 'enabled' | 'controlScroll' | 'thinkAutoExpand' | 'logarithmicFade'): boolean => {
    const value = section?.[key]
    return typeof value === 'boolean' ? value : DEFAULT_STREAM_SETTINGS[key]
  }
  const motion = section?.motionPreference
  return {
    enabled: boolean('enabled'),
    controlScroll: boolean('controlScroll'),
    motionPreference: motion === 'auto' || motion === 'force-smooth' || motion === 'force-reduced'
      ? motion
      : DEFAULT_STREAM_SETTINGS.motionPreference,
    thinkAutoExpand: boolean('thinkAutoExpand'),
    logarithmicFade: boolean('logarithmicFade'),
  }
}

/** Runtime knobs exposed only while the diagnostics switch is enabled. */
export interface StreamDebugTuning {
  /** Multiplier applied to the reveal cadence (1 = preset default). */
  revealScale: number
  /** Multiplier for backlog pressure in the adaptive reveal queue. */
  queuePressure: number
  /** Upper bound for reveal cadence, in characters per second. */
  maxRevealCps: number
  /** Spring stiffness used by the conversation follower. */
  springStiffness: number
  /** Spring damping used by the conversation follower. */
  springDamping: number
  /** Spring mass used by the conversation follower. */
  springMass: number
  /** Predictive runway before the fixed conversation chrome, in pixels. */
  runwayPx: number
  /** Response time for opening/closing the predictive runway, in ms. */
  reserveResponseMs: number
  /** Lowest reveal multiplier when visual lag fills the safe paint room. */
  backpressureMinScale: number
}

/** Defaults preserve the production engine exactly. */
export const DEFAULT_STREAM_DEBUG_TUNING: StreamDebugTuning = {
  revealScale: 1,
  queuePressure: 0.85,
  maxRevealCps: 600,
  springStiffness: 130,
  springDamping: 24,
  springMass: 1,
  runwayPx: 72,
  reserveResponseMs: 180,
  backpressureMinScale: 0.55,
}

/**
 * How the typewriter reveal responds to the OS reduced-motion preference.
 * Credit: three-state design proposed by @Zn-Dk in #21/#22.
 */
export type StreamMotionPreference =
  /** Follow the OS preference: reduced-motion users get raw text (accessibility first). */
  | 'auto'
  /** Always run the smoothing engine, ignoring the OS preference. */
  | 'force-smooth'
  /** Always render raw text, ignoring the OS preference. */
  | 'force-reduced'

/**
 * Preferences a user may set. Deliberately separate from {@link StreamConfig}
 * because the two change at different times: composition-time values go
 * through the boot global, a live UI edit goes through the protected plugin RPC.
 */
export interface StreamSettings {
  /**
   * Whether this plugin replaces and wraps Harness conversation renderers.
   * Off returns all rendering ownership to the built-in UI.
   */
  enabled: boolean
  /**
   * Whether this plugin also takes over conversation bottom-follow. Off leaves
   * scroll ownership to the Harness; text reveal still runs.
   */
  controlScroll: boolean
  /**
   * How the reveal honors the OS reduced-motion preference. `auto` preserves
   * the accessibility-first default; `force-smooth` keeps the engine on
   * machines where a system-wide reduce-motion switch (performance tooling,
   * RDP sessions, forced browser flags) would otherwise bypass it silently.
   */
  motionPreference: StreamMotionPreference
  /**
   * Whether a reasoning ("Think") block auto-expands while it is the
   * streaming tail. Off keeps the block collapsed — the user can still open
   * it by hand — and stops the running state from re-owning the disclosure.
   */
  thinkAutoExpand: boolean
  /** Logarithmic text fade for the answer and expanded thinking body. */
  logarithmicFade: boolean
  /** Whether the live renderer diagnostics panel is enabled. */
  debugEnabled: boolean
  /** Values edited by the diagnostics panel. */
  debugTuning: StreamDebugTuning
}

/** Defaults shared by the Host schema and the client-side fallback. */
export const DEFAULT_STREAM_SETTINGS: StreamSettings = {
  enabled: true,
  controlScroll: true,
  motionPreference: 'auto',
  thinkAutoExpand: true,
  logarithmicFade: false,
  debugEnabled: false,
  debugTuning: DEFAULT_STREAM_DEBUG_TUNING,
}

/** Defaults of the live preferences, shared by the Host schema and the browser. */
export const DEFAULT_STREAM_PREFERENCES: StreamPreferences = {
  enabled: DEFAULT_STREAM_SETTINGS.enabled,
  controlScroll: DEFAULT_STREAM_SETTINGS.controlScroll,
  motionPreference: DEFAULT_STREAM_SETTINGS.motionPreference,
  thinkAutoExpand: DEFAULT_STREAM_SETTINGS.thinkAutoExpand,
  logarithmicFade: DEFAULT_STREAM_SETTINGS.logarithmicFade,
}
