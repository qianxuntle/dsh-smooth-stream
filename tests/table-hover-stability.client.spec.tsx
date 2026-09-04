import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  TABLE_HOVER_STABILITY_SELECTOR,
  TABLE_HOVER_STABILITY_STYLE_ID,
  horizontalScrollbarGutter,
  installTableHoverStability,
} from '../src/client/tableHoverStability.ts'

afterEach(() => {
  document.getElementById(TABLE_HOVER_STABILITY_STYLE_ID)?.remove()
  vi.restoreAllMocks()
})

describe('wide Markdown table hover stability', () => {
  it('reports zero for overlay scrollbars and the consumed height for classic scrollbars', () => {
    expect(horizontalScrollbarGutter({ offsetHeight: 100, clientHeight: 100 })).toBe(0)
    expect(horizontalScrollbarGutter({ offsetHeight: 108, clientHeight: 100 })).toBe(8)
  })

  it('scopes the measured gutter to conversation tables', () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100)

    const dispose = installTableHoverStability()
    const style = document.getElementById(TABLE_HOVER_STABILITY_STYLE_ID)

    expect(style?.textContent).toBe(`${TABLE_HOVER_STABILITY_SELECTOR}{--dsh-scrollbar-width:0px}`)
    expect(style?.textContent).not.toContain('table{')

    dispose()
    expect(document.getElementById(TABLE_HOVER_STABILITY_STYLE_ID)).toBeNull()
  })
})
