import { describe, expect, it, vi } from 'vitest'
import {
  createConfigFormSettingsApi,
  type ConfigFormPathOp,
  type ConfigFormScope,
  type ConfigFormScopeSnapshot,
} from '../src/client/smooth-stream-config-form.ts'
import { DEFAULT_STREAM_PREFERENCES, DEFAULT_STREAM_SETTINGS } from '../src/settings.ts'

/** One entry's Host document, as the shared configuration form serves it. */
function fakeForm(initial: ConfigFormScopeSnapshot): ConfigFormScope & {
  ops: ConfigFormPathOp[][]
  revisions: Array<number | undefined>
} {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const ops: ConfigFormPathOp[][] = []
  const revisions: Array<number | undefined> = []
  return {
    ops,
    revisions,
    getSnapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    mutate: async (edits, revision) => {
      ops.push([...edits])
      revisions.push(revision)
      if (!snapshot.writable) return false
      const value = { ...snapshot.value }
      for (const edit of edits) value[edit.path[0] as string] = edit.value
      snapshot = { ...snapshot, value, revision: (snapshot.revision ?? 0) + 1 }
      for (const listener of listeners) listener()
      return true
    },
  }
}

const READY: ConfigFormScopeSnapshot = {
  status: 'ready',
  value: { ...DEFAULT_STREAM_PREFERENCES, thinkAutoExpand: false },
  writable: true,
  revision: 7,
}

const INFO = { version: '9.9.9', installation: 'npm' } as const

describe('config-form settings adapter', () => {
  it('reads the accepted section into the card view', async () => {
    const api = createConfigFormSettingsApi(fakeForm(READY), INFO)
    await expect(api.read()).resolves.toEqual({
      version: '9.9.9',
      installation: 'npm',
      writable: true,
      ...DEFAULT_STREAM_PREFERENCES,
      thinkAutoExpand: false,
      // Package updates belong to the Host plugin manager on this generation.
      canUpgrade: false,
    })
  })

  it('waits for a loading document instead of reporting the surface unavailable', async () => {
    const form = fakeForm({ status: 'loading', value: undefined, writable: false, revision: undefined })
    const api = createConfigFormSettingsApi(form, INFO)
    const pending = api.read()
    // The Host answers after the read has already been requested.
    await new Promise(resolve => { setTimeout(resolve, 0) })
    form.subscribe(() => {})()
    await expect(Promise.race([pending, Promise.resolve('pending')])).resolves.toBe('pending')
  })

  it('writes every preference as one revision-fenced mutation', async () => {
    const form = fakeForm(READY)
    const api = createConfigFormSettingsApi(form, INFO)
    const view = await api.write({
      enabled: true,
      controlScroll: false,
      motionPreference: 'force-reduced',
      thinkAutoExpand: true,
      logarithmicFade: true,
    })
    expect(form.ops).toEqual([[
      { op: 'set', path: ['enabled'], value: true },
      { op: 'set', path: ['controlScroll'], value: false },
      { op: 'set', path: ['motionPreference'], value: 'force-reduced' },
      { op: 'set', path: ['thinkAutoExpand'], value: true },
      { op: 'set', path: ['logarithmicFade'], value: true },
    ]])
    // The revision the editor read fences the write, so a stale form is refused
    // by the Host rather than overwriting a newer one.
    expect(form.revisions).toEqual([7])
    expect(view.thinkAutoExpand).toBe(true)
    expect(view.logarithmicFade).toBe(true)
  })

  it('reports a refused write and a read-only document', async () => {
    const refused = fakeForm(READY)
    refused.mutate = async () => false
    const api = createConfigFormSettingsApi(refused, INFO)
    await expect(api.write({ ...DEFAULT_STREAM_PREFERENCES })).rejects.toThrow(/refused/)

    const readOnly = fakeForm({ ...READY, writable: false })
    const readOnlyApi = createConfigFormSettingsApi(readOnly, INFO)
    await expect(readOnlyApi.write({ ...DEFAULT_STREAM_PREFERENCES })).rejects.toThrow(/read-only/)
  })

  it('reports an unserved entry rather than inventing defaults', async () => {
    const api = createConfigFormSettingsApi(
      fakeForm({ status: 'unavailable', value: undefined, writable: false, revision: undefined }),
      INFO,
    )
    await expect(api.read()).rejects.toThrow(/does not serve/)
  })

  it('leaves the diagnostics surface to the generation that serves it', async () => {
    const api = createConfigFormSettingsApi(fakeForm(READY), INFO)
    // The nested tuning block is not part of this document: reporting it as
    // available would offer writes nothing would accept.
    await expect(api.readDebug()).rejects.toThrow(/legacy/)
    await expect(api.writeDebug({
      debugEnabled: true,
      debugTuning: DEFAULT_STREAM_SETTINGS.debugTuning,
    })).rejects.toThrow(/legacy/)
  })

  it('follows accepted document changes for live preferences', async () => {
    const form = fakeForm(READY)
    const api = createConfigFormSettingsApi(form, INFO)
    const listener = vi.fn()
    const detach = api.subscribe?.(listener)
    expect(detach).toBeTypeOf('function')
    await api.write({ ...DEFAULT_STREAM_PREFERENCES, controlScroll: true })
    expect(listener).toHaveBeenCalled()
  })
})
