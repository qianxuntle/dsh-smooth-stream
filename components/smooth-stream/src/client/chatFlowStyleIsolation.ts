const HOST_PLUGIN = '@deepseek-ai/dsh-client-ui-chat'
const SHEET_ID = `${HOST_PLUGIN}/ChatView.module.css`
const FLOW_SLOT = '[data-slot="conversation.chat.flow"]'
const NODE_SLOT = '[data-slot="conversation.chat.node"]'
export const FLOW_VISIBLE_ATTRIBUTE = 'data-dsh-smooth-flow-visible'
export const FLOW_OLDER_ATTRIBUTE = 'data-dsh-smooth-flow-older'
const VISIBLE_PATTERN = /:not\(\[hidden\]\):not\(\.([\w-]+):is\(:empty,\s*:has\(>\s*\[data-slot="conversation\.chat\.node"\]:empty\)\)\)/g
const VISIBLE_SELECTOR = `[${FLOW_VISIBLE_ATTRIBUTE}]`.repeat(4)

/**
 * Let the browser skip the rows that are scrolled out of view.
 *
 * A long conversation keeps every row in the document, and the answer grows
 * on every reveal commit — so each frame re-lays-out the whole transcript.
 * Measured in the real app, the frame was ~17ms of work with the plugin's
 * own clock doing 0.01ms of it: the cost was the browser walking ~19k
 * nodes, almost all of them far above the viewport.
 *
 * `content-visibility: auto` skips the layout, paint and style of the
 * off-screen rows and keeps their size, so the scrollbar and the scroll
 * position stay exactly as they were. `auto <size>` lets the browser
 * remember a row's real height once it has been rendered, so nothing
 * shifts as the conversation grows.
 */
const FLOW_ROW_SHEET_ID = 'dsh-smooth-stream/flow-rows'
const FLOW_ROW_STYLE = `
[data-chat-flow] > *,
${FLOW_SLOT} > * {
  content-visibility: auto;
  contain-intrinsic-size: auto 240px;
}
`

function installFlowRowContainment(): () => void {
  if (typeof document === 'undefined') return () => {}
  const existing = document.querySelector<HTMLStyleElement>(
    `style[data-plugin-css="${FLOW_ROW_SHEET_ID}"]`,
  )
  if (existing !== null) return () => {}
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-smooth-output'
  style.dataset.pluginCss = FLOW_ROW_SHEET_ID
  style.textContent = FLOW_ROW_STYLE
  document.head.appendChild(style)
  return () => { style.remove() }
}

interface FlowClasses {
  column: string
  row: string
  older?: string
}

interface FlowRule {
  original: string
  replacement: string
}

export function installChatFlowStyleIsolation(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
  const removeContainment = installFlowRowContainment()
  const patches = new Map<CSSStyleRule, FlowRule>()
  const classes = new Map<string, FlowClasses>()
  const owned = new Map<Element, Map<string, string | null>>()

  const setFlag = (element: Element, name: string, enabled: boolean): void => {
    let attributes = owned.get(element)
    if (attributes === undefined) {
      attributes = new Map()
      owned.set(element, attributes)
    }
    if (!attributes.has(name)) attributes.set(name, element.getAttribute(name))
    if (element.hasAttribute(name) !== enabled) element.toggleAttribute(name, enabled)
  }

  const restoreElement = (element: Element, attributes: Map<string, string | null>): void => {
    for (const [name, value] of attributes) {
      if (value === null) element.removeAttribute(name)
      else element.setAttribute(name, value)
    }
    owned.delete(element)
  }

  const groupFor = (container: Element | null): FlowClasses | undefined => {
    if (container === null) return undefined
    for (const group of classes.values()) {
      if (container.classList.contains(group.column)
        || container.matches(FLOW_SLOT) && container.parentElement?.classList.contains(group.column)) return group
    }
    return undefined
  }

  const updateRow = (row: Element, group: FlowClasses): void => {
    const empty = row.classList.contains(group.row)
      && (row.matches(':empty') || [...row.children].some(child => child.matches(`${NODE_SLOT}:empty`)))
    setFlag(row, FLOW_VISIBLE_ATTRIBUTE, !row.hasAttribute('hidden') && !empty)
  }

  const updateContainer = (container: Element, group: FlowClasses): void => {
    for (const row of container.children) {
      updateRow(row, group)
      if (row.matches(FLOW_SLOT)) {
        for (const child of row.children) updateRow(child, group)
      }
    }
    if (container.classList.contains(group.column) && group.older !== undefined) {
      setFlag(container, FLOW_OLDER_ATTRIBUTE, [...container.children].some(child => child.classList.contains(group.older!)))
    }
  }

  const discover = (): void => {
    const pending = new Map<CSSStyleRule, FlowRule>()
    for (const style of document.querySelectorAll<HTMLStyleElement>(`style[data-plugin="${HOST_PLUGIN}"][data-plugin-css="${SHEET_ID}"]`)) {
      for (const rule of [...(style.sheet?.cssRules ?? [])]) {
        if (!('selectorText' in rule)) continue
        const candidate = rule as CSSStyleRule
        const original = candidate.selectorText
        if (patches.get(candidate)?.replacement === original || !original.includes(FLOW_SLOT)) continue
        const column = /\.([\w-]+_column)\b/.exec(original)?.[1]
        const row = [...original.matchAll(VISIBLE_PATTERN)][0]?.[1]
        if (column === undefined || row === undefined) continue
        const olderPattern = new RegExp(`\\.${column}:has\\(>\\s*\\.([\\w-]+)\\)`, 'g')
        const older = [...original.matchAll(olderPattern)][0]?.[1] ?? classes.get(column)?.older
        classes.set(column, { column, row, ...(older === undefined ? {} : { older }) })
        const replacement = original.replace(VISIBLE_PATTERN, VISIBLE_SELECTOR)
          .replace(olderPattern, `.${column}[${FLOW_OLDER_ATTRIBUTE}]`)
        pending.set(candidate, { original, replacement })
      }
    }
    for (const group of classes.values()) {
      for (const column of document.querySelectorAll(`.${group.column}`)) updateContainer(column, group)
    }
    for (const [rule, patch] of pending) {
      rule.selectorText = patch.replacement
      patches.set(rule, patch)
    }
    for (const [element, attributes] of owned) {
      if (!element.isConnected) restoreElement(element, attributes)
    }
  }

  const observer = new MutationObserver(records => {
    const containers = new Map<Element, FlowClasses>()
    const rows = new Map<Element, FlowClasses>()
    let discoverNeeded = false
    let removedRows = false
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement
      if (target === null) continue
      const containerGroup = groupFor(target)
      if (containerGroup !== undefined) {
        containers.set(target, containerGroup)
        removedRows ||= record.removedNodes.length > 0
      } else {
        const row = target.matches(NODE_SLOT) ? target.parentElement : target
        const group = groupFor(row?.parentElement ?? null)
        if (row !== null && group !== undefined) rows.set(row, group)
      }
      if (record.type !== 'childList') continue
      if (target.matches(`style[data-plugin="${HOST_PLUGIN}"]`)) discoverNeeded = true
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (!(node instanceof Element)) continue
        if (node.matches(`style[data-plugin="${HOST_PLUGIN}"], [data-chat-flow]`)
          || node.querySelector('[data-chat-flow]') !== null) discoverNeeded = true
      }
    }
    if (discoverNeeded) discover()
    else {
      for (const [container, group] of containers) updateContainer(container, group)
      for (const [row, group] of rows) updateRow(row, group)
    }
    if (removedRows) {
      for (const [element, attributes] of owned) {
        if (!element.isConnected) restoreElement(element, attributes)
      }
    }
  })

  discover()
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['hidden', 'class', 'data-slot'],
  })
  return () => {
    observer.disconnect()
    removeContainment()
    for (const [rule, patch] of patches) {
      if (rule.selectorText === patch.replacement) rule.selectorText = patch.original
    }
    for (const [element, attributes] of owned) restoreElement(element, attributes)
  }
}
