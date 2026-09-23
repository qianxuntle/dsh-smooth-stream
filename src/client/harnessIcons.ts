/**
 * Cross-generation icon resolution for the Harness primitives module.
 *
 * DSH renamed its icon exports: `IconThinkOutline14` / `IconCloseOutline16`
 * (artwork name + fixed pixel size) became `IconThinkOutlineRegular` /
 * `IconThinkOutlineMedium` (stroke family + a `size` prop). The client module
 * table answers whatever the booting kernel ships, so a static import of one
 * generation's name is `undefined` on the other, and rendering an undefined
 * component throws React error #130. That throw is not a cosmetic failure: the
 * slot render machinery retires ("abdicates") the crashed entry and the shipped
 * renderer takes the seat for the rest of the page's life, so one renamed icon
 * silently removed the whole stream engine — no typewriter, no follow, and no
 * auto-expanded Think block.
 *
 * Every icon therefore resolves at runtime, modern name first, legacy name
 * second, and falls back to inline artwork when neither exists. The resolver
 * returns a component rather than a possibly-undefined value so no call site
 * can reintroduce the crash.
 */

import { createElement, type ReactElement } from 'react'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives'

/** Icon props this plugin uses; `size` is the pixel box it wants drawn. */
export interface HarnessIconProps {
  size?: number | undefined
  className?: string | undefined
}

type HarnessIcon = (props: HarnessIconProps) => ReactElement

/** Last-resort artwork: simple outline paths in the requested box. */
function fallbackArtwork(
  pathData: readonly string[],
  viewBox: number,
): (props: HarnessIconProps) => ReactElement {
  return ({ size, className }) => createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: `0 0 ${viewBox} ${viewBox}`,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      className,
      'aria-hidden': true,
    },
    ...pathData.map((d, index) => createElement('path', { key: index, d })),
  )
}

/**
 * Read one export without trusting the module object's shape: a proxy-backed
 * namespace (or a test double) can throw on an unknown name instead of
 * answering `undefined`, and a compatibility probe must never be the thing
 * that crashes a render.
 */
function lookup(table: Record<string, unknown>, name: string): unknown {
  try {
    return table[name]
  } catch {
    return undefined
  }
}

/**
 * Resolve one icon across Harness generations.
 * @param names - Export names to try in order; only the first that exists is used.
 * @param size - Pixel box the original artwork defaulted to, preserved because
 * the modern family defaults to a different size for some artwork.
 * @param fallback - Paths drawn when no generation provides the export.
 * @param viewBox - Coordinate box those fallback paths were authored in.
 * @returns A component that always renders an icon.
 */
function resolveIcon(
  names: readonly string[],
  size: number,
  fallback: readonly string[],
  viewBox: number,
): HarnessIcon {
  const table = primitives as unknown as Record<string, unknown>
  const found = names
    .map(name => lookup(table, name))
    .find(value => typeof value === 'function'
      || (typeof value === 'object' && value !== null && '$$typeof' in value))
  if (found === undefined) {
    // The render must survive, but a rename the resolver did not learn about is
    // a real finding: say so once, by name, instead of degrading silently.
    console.warn(
      `[dsh-smooth-stream] primitives module provides none of ${names.join(' / ')}; `
      + 'drawing the plugin\'s fallback artwork. Update src/client/harnessIcons.ts for this Harness generation.',
    )
    return fallbackArtwork(fallback, viewBox)
  }
  const Artwork = found as (props: HarnessIconProps) => ReactElement
  // `size` is defaulted rather than forced: a call site that asks for another
  // box (the Think glyph is drawn at the row's 14px, not the family's 16px)
  // still wins.
  return props => createElement(Artwork, { size, ...props })
}

/** Disclosure chevron, 14px. */
export const IconChevronDown14 = resolveIcon(
  ['IconChevronDownOutlineRegular', 'IconChevronDownOutline14'],
  14,
  ['M3.6 5.4 7 8.8l3.4-3.4'],
  14,
)

/** Reasoning ("Think") glyph, 14px. */
export const IconThink14 = resolveIcon(
  ['IconThinkOutlineRegular', 'IconThinkOutline14'],
  14,
  ['M7 2.6v8.8', 'M2.6 7h8.8', 'M3.9 3.9l6.2 6.2', 'M10.1 3.9 3.9 10.1'],
  14,
)

/** Reload action, 14px. */
export const IconRefresh14 = resolveIcon(
  ['IconRefreshOutlineRegular', 'IconRefreshOutline14'],
  14,
  ['M11.6 5.4A4.6 4.6 0 1 0 12 8.2', 'M11.8 2.4v3.1H8.7'],
  14,
)

/** Reload action, 16px. */
export const IconRefresh16 = resolveIcon(
  ['IconRefreshOutlineRegular', 'IconRefreshOutline16'],
  16,
  ['M13.2 6.2A5.2 5.2 0 1 0 13.7 9.4', 'M13.4 2.8v3.5h-3.5'],
  16,
)

/** Close action, 16px. */
export const IconClose16 = resolveIcon(
  ['IconCloseOutlineRegular', 'IconCloseOutline16'],
  16,
  ['M4.6 4.6l6.8 6.8', 'M11.4 4.6l-6.8 6.8'],
  16,
)

/** Source-code action, 16px. */
export const IconCode16 = resolveIcon(
  ['IconCodeOutlineRegular', 'IconCodeOutline16'],
  16,
  ['M6.2 5 3.4 8l2.8 3', 'M9.8 5l2.8 3-2.8 3'],
  16,
)

/** Copy action, 16px. */
export const IconCopy16 = resolveIcon(
  ['IconCopyOutlineRegular', 'IconCopyOutline16'],
  16,
  ['M5.8 5.8h5.6v5.6H5.8z', 'M10.2 5.8V4.4a.7.7 0 0 0-.7-.7H4.4a.7.7 0 0 0-.7.7v5.1a.7.7 0 0 0 .7.7h1.4'],
  16,
)

/** Help action, 14px. */
export const IconQuestion14 = resolveIcon(
  ['IconQuestionOutlineRegular', 'IconQuestionOutline14'],
  14,
  ['M7 12.3A5.3 5.3 0 1 0 7 1.7a5.3 5.3 0 0 0 0 10.6Z', 'M5.6 5.7a1.5 1.5 0 1 1 1.9 1.6c-.4.1-.6.4-.6.8v.3', 'M6.9 10.4h.02'],
  14,
)
