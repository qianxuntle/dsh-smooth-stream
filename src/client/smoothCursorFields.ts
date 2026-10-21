/**
 * Field recognition for the smooth caret, merged from the smooth-cursor-global
 * plugin (MIT), which this plugin now replaces. One predicate set decides which
 * controls lose their native caret, so the stylesheet and the event handlers can
 * never disagree about coverage.
 */

export const SUPPORTED_INPUT_TYPES = ['text', 'search', 'email', 'url', 'password', 'number'] as const

/**
 * Named contenteditable surfaces the caret takes over:
 * - the DSH composer (Lexical): `[data-composer-input]`;
 * - CodeMirror 6 editors: `.cm-content` — CM6 renders contenteditable="false" for
 *   a read-only view, so read-only viewers never activate the smooth caret.
 *
 * The `contenteditable="true"` requirement is deliberate: it is also what retires
 * the caret while the composer is disabled for a submit.
 */
export const CONTENTEDITABLE_SELECTORS = [
  '[data-composer-input][contenteditable="true"]',
  '.cm-content[contenteditable="true"]',
] as const

/** Every control whose native caret the smooth caret replaces. */
export const INPUT_SELECTOR = [
  'textarea:not(.xterm-helper-textarea):not([data-native-caret]):not([readonly]):enabled',
  ...SUPPORTED_INPUT_TYPES.map(type => `input[type=${type}]:not([data-native-caret]):not([readonly]):enabled`),
  ...CONTENTEDITABLE_SELECTORS.map(selector => `${selector}:not([data-native-caret])`),
].join(',')

export type CursorField = HTMLTextAreaElement | HTMLInputElement | HTMLElement

/** The terminal owns its own caret; never take it over. */
function isTerminalField(element: Element): boolean {
  return element.closest('.xterm, [data-sidebar-terminal]') !== null
}

export function isSupportedField(element: Element): element is CursorField {
  if (isTerminalField(element)) return false
  if (element.matches('[data-native-caret]')) return false
  if (typeof HTMLTextAreaElement !== 'undefined' && element instanceof HTMLTextAreaElement) return !element.readOnly && !element.matches(':disabled')
  if (typeof HTMLInputElement !== 'undefined' && element instanceof HTMLInputElement) {
    return !element.readOnly && !element.matches(':disabled') && (SUPPORTED_INPUT_TYPES as readonly string[]).includes((element.type || 'text').toLowerCase())
  }
  if (typeof HTMLElement !== 'undefined' && element instanceof HTMLElement) {
    return CONTENTEDITABLE_SELECTORS.some(selector => element.matches(selector))
  }
  return false
}

/**
 * Resolve the field an event belongs to. Event targets are frequently a child
 * text node's element, so walk up to the editor the caret is measured against.
 */
export function fieldOf(target: EventTarget | null): CursorField | undefined {
  if (!(typeof Element !== 'undefined' && target instanceof Element)) return undefined
  if (isTerminalField(target)) return undefined
  if (isSupportedField(target)) return target
  for (const selector of CONTENTEDITABLE_SELECTORS) {
    const editor = target.closest<HTMLElement>(selector)
    if (editor !== null && isSupportedField(editor)) return editor
  }
  return undefined
}

/**
 * What the drift guard compares. A programmatic value clear fires no key or input
 * event, and a composer that moves under a transform changes neither.
 */
export function signatureOf(el: CursorField): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    return `${String(el.value).length}:${el.selectionStart ?? 0}`
  }
  const selection = window.getSelection()
  return `${String(el.textContent ?? '').length}:${selection?.anchorOffset ?? 0}:${selection?.focusOffset ?? 0}`
}
