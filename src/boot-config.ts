/**
 * Host-rendered configuration bootstrap for the browser half: each index
 * response embeds the schema-validated plugin config as a window global the
 * client entry reads at apply time. Same pattern as ui-theme's boot theme.
 */

import { STREAM_BOOT_GLOBAL, type StreamBootConfig } from './config.ts'

/**
 * Symbol cosmokit tags a live config reference with. Spelled here rather than
 * imported so this bridge stays dependency-free; the loader and the settings
 * projection use the same registered symbol.
 */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * Replace live config references with the values they carry.
 *
 * A `volatile()` Config field reaches its plugin as a reference object, not as
 * the value: the loader keeps the reference stable and writes accepted updates
 * into it. `JSON.stringify` would serialize the wrapper instead of the value,
 * so the boot payload is unwrapped first — the browser decodes configuration,
 * not runtime references.
 * @param value - Parsed config, possibly holding live references.
 * @returns The same shape with every reference replaced by its snapshot.
 */
export function plainConfigValue<T>(value: T): T {
  if (typeof value === 'object' && value !== null && VOLATILE_WRITE in (value as object)) {
    return plainConfigValue((value as unknown as { get(): T }).get())
  }
  if (Array.isArray(value)) return value.map(entry => plainConfigValue(entry)) as unknown as T
  if (typeof value === 'object' && value !== null) {
    const source = value as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(source).map(([key, entry]) => [key, plainConfigValue(entry)]),
    ) as unknown as T
  }
  return value
}

/** Build the inline script assigning the validated config to the boot global. */
function bootConfigScript(config: StreamBootConfig): string {
  return `<script>window[${JSON.stringify(STREAM_BOOT_GLOBAL)}]=${JSON.stringify(config)}</script>`
}

/**
 * Insert the config bootstrap immediately after the opening body tag, before
 * any plugin bundle runs. Body-less fragments receive it at the end, where
 * the HTML parser has already synthesized a body.
 * @param html - Raw application index HTML.
 * @param config - Schema-validated plugin configuration, references unwrapped.
 * @returns HTML containing the config bootstrap.
 */
export function injectStreamConfig(html: string, config: StreamBootConfig): string {
  const script = bootConfigScript(config)
  const body = /<body(?:\s[^>]*)?>/i.exec(html)
  if (body === null) return `${html}${script}`
  const at = body.index + body[0].length
  return `${html.slice(0, at)}${script}${html.slice(at)}`
}
