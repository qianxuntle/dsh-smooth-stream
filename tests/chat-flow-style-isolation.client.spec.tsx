import { afterEach, describe, expect, it, vi } from 'vitest'
import { FLOW_OLDER_ATTRIBUTE, FLOW_VISIBLE_ATTRIBUTE, installChatFlowStyleIsolation } from '../components/smooth-stream/src/client/chatFlowStyleIsolation.ts'

const visible = ':not([hidden]):not(.host_flowItem:is(:empty, :has(> [data-slot="conversation.chat.node"]:empty)))'
const selector = `:is(.host_column, [data-slot="conversation.chat.flow"]) > ${visible} ~ ${visible}, .host_column:has(> .host_older) > [data-slot="conversation.chat.flow"] > ${visible}`
const originalCss = `${selector} { margin-top: var(--dsh-chat-flow-gap, 6px) }`
let dispose: (() => void) | undefined
const styles: HTMLStyleElement[] = []

function sheet(owner = '@deepseek-ai/dsh-client-ui-chat'): HTMLStyleElement {
  const style = document.createElement('style')
  style.dataset.plugin = owner
  style.dataset.pluginCss = '@deepseek-ai/dsh-client-ui-chat/ChatView.module.css'
  style.textContent = originalCss
  document.head.appendChild(style)
  styles.push(style)
  return style
}

function flow(): { column: HTMLElement, slot: HTMLElement, row: HTMLElement, node: HTMLElement } {
  const column = document.createElement('div')
  column.className = 'host_column'
  column.setAttribute('data-chat-flow', '')
  column.innerHTML = '<div class="host_older"></div><div data-slot="conversation.chat.flow"><div class="host_flowItem"><div data-slot="conversation.chat.node"></div></div></div>'
  document.body.appendChild(column)
  const slot = column.lastElementChild as HTMLElement
  const row = slot.firstElementChild as HTMLElement
  return { column, slot, row, node: row.firstElementChild as HTMLElement }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  for (const style of styles.splice(0)) style.remove()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('Host chat flow selector isolation', () => {
  it('replaces only the known Host selectors, preserving declarations and specificity', () => {
    const host = sheet()
    const other = sheet('another-plugin')
    const { column, row, node } = flow()
    node.textContent = 'reply'
    dispose = installChatFlowStyleIsolation()
    const rule = host.sheet!.cssRules[0] as CSSStyleRule
    expect(rule.selectorText).not.toContain(':has(')
    expect(rule.selectorText).toContain(`[${FLOW_VISIBLE_ATTRIBUTE}]`.repeat(4))
    expect(rule.style.getPropertyValue('margin-top')).toBe('var(--dsh-chat-flow-gap, 6px)')
    expect((other.sheet!.cssRules[0] as CSSStyleRule).selectorText).toBe(selector)
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    expect(column.hasAttribute(FLOW_OLDER_ATTRIBUTE)).toBe(true)
    dispose()
    dispose = undefined
    expect(rule.selectorText).toBe(selector)
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(false)
    expect(column.hasAttribute(FLOW_OLDER_ATTRIBUTE)).toBe(false)
  })

  it('tracks empty, hidden, and revealed rows without changing their DOM content', async () => {
    sheet()
    const { row, node, column } = flow()
    dispose = installChatFlowStyleIsolation()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(false)
    node.textContent = 'reply'
    await Promise.resolve()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    row.setAttribute('hidden', 'until-found')
    await Promise.resolve()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(false)
    row.removeAttribute('hidden')
    await Promise.resolve()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    node.textContent = ''
    column.firstElementChild!.remove()
    await Promise.resolve()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(false)
    expect(column.hasAttribute(FLOW_OLDER_ATTRIBUTE)).toBe(false)
    expect(row.firstElementChild).toBe(node)
  })

  it('does not rescan row visibility for streamed text inside a nonempty node', async () => {
    sheet()
    const { row, node } = flow()
    node.innerHTML = '<p>reply</p>'
    dispose = installChatFlowStyleIsolation()
    const match = vi.spyOn(row, 'matches')
    node.firstChild!.firstChild!.nodeValue = 'reply grows'
    await Promise.resolve()
    expect(match).not.toHaveBeenCalled()
    expect(row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
  })

  it('preserves preexisting attributes and cleans detached rows', async () => {
    sheet()
    const { row, node } = flow()
    row.setAttribute(FLOW_VISIBLE_ATTRIBUTE, 'previous')
    node.textContent = 'reply'
    dispose = installChatFlowStyleIsolation()
    row.remove()
    await Promise.resolve()
    expect(row.getAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe('previous')
    dispose()
    dispose = undefined
    expect(row.getAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe('previous')
  })

  it('handles a late Host stylesheet, new viewport, and stylesheet replacement', async () => {
    dispose = installChatFlowStyleIsolation()
    const host = sheet()
    const first = flow()
    first.node.textContent = 'first'
    await Promise.resolve()
    expect(first.row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    const second = flow()
    second.node.textContent = 'second'
    host.textContent = originalCss
    await Promise.resolve()
    expect((host.sheet!.cssRules[0] as CSSStyleRule).selectorText).not.toContain(':has(')
    expect(second.row.hasAttribute(FLOW_VISIBLE_ATTRIBUTE)).toBe(true)
    dispose()
    dispose = undefined
    expect((host.sheet!.cssRules[0] as CSSStyleRule).selectorText).toBe(selector)
  })
})
