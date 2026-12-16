import { effectScope, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionCatalog, SessionMatch } from '../types/session-source'
import { sessionApi } from '../api/session-sources'
import { useSessionSources } from './useSessionSources'

vi.mock('element-plus', () => ({ ElMessage: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('../api/session-sources', () => ({ sessionApi: { list: vi.fn(), preview: vi.fn(), save: vi.fn(), pickDirectory: vi.fn() } }))

const catalog: SessionCatalog = {
  canPickDirectory: true,
  roots: [{ id: 'builtin-codex', path: '/codex', preset: 'codex' }, { id: 'granted', path: '/other' }],
  sources: [{
    id: 'codex', revision: 0, rootId: 'builtin-codex', enabled: true, notify: true,
    rule: {
      version: 1, preset: 'codex', root: '/codex', name: 'Codex', pattern: '**/*.jsonl',
      format: 'jsonl', completion: { field: 'payload.type', equals: 'task_complete' },
    },
  }],
}

describe('session source controls', () => {
  let scope: ReturnType<typeof effectScope>
  let view: ReturnType<typeof useSessionSources>
  beforeEach(async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.mocked(sessionApi.list).mockResolvedValue(catalog)
    vi.mocked(sessionApi.preview).mockResolvedValue({ results: [{ line: 3, hit: '完成' }] })
    scope = effectScope()
    view = scope.run(() => useSessionSources(vi.fn()))!
    await view.refresh()
  })

  afterEach(() => {
    scope.stop()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  it('defaults to Codex, aborts stale previews and ignores late responses', async () => {
    let finish!: (value: { results: SessionMatch[] }) => void
    vi.mocked(sessionApi.preview).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    expect(view.selection.value).toBe('codex')
    await vi.advanceTimersByTimeAsync(250)
    const signal = vi.mocked(sessionApi.preview).mock.calls[0]![3]
    view.select('json')
    await nextTick()
    expect(signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(250)
    finish({ results: [] })
    await nextTick()
    expect(view.hits.value).toBe(1)
  })

  it('requires an authorized root and a successful preview, and never saves samples', async () => {
    view.select('jsonl')
    view.chooseRoot('builtin-codex')
    await nextTick()
    await vi.advanceTimersByTimeAsync(250)
    expect(view.authorized.value).toBe(false)
    expect(view.canSave.value).toBe(false)
    view.chooseRoot('granted')
    await nextTick()
    expect(view.canSave.value).toBe(false)
    await vi.advanceTimersByTimeAsync(250)
    expect(view.canSave.value).toBe(true)
    vi.mocked(sessionApi.save).mockImplementation(async input => ({
      ...catalog, sources: [...catalog.sources, { ...input, id: 'custom-1', revision: 1 }],
    }))
    await view.save()
    const sent = vi.mocked(sessionApi.save).mock.calls[0]![0]
    expect(sent).toMatchObject({ rootId: 'granted', notify: false, rule: { root: '/other' } })
    expect(sent).not.toHaveProperty('sample')
    expect(view.selection.value).toBe('custom-1')
    view.switchFormat('json')
    expect(view.editor.value.form.format).toBe('json')
    expect(view.source.value?.id).toBe('custom-1')
  })

  it('keeps pause available for a saved rule even when its sample does not match', async () => {
    vi.mocked(sessionApi.preview).mockResolvedValue({ results: [] })
    await vi.advanceTimersByTimeAsync(250)
    expect(view.canSave.value).toBe(false)
    view.editor.value.enabled = false
    expect(view.canSave.value).toBe(true)
    vi.mocked(sessionApi.save).mockResolvedValue(catalog)
    await view.save()
    expect(sessionApi.save).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, id: 'codex', revision: 0 }))
  })

  it('allows a notification-only edit without a matching sample, but still validates rule changes', async () => {
    vi.mocked(sessionApi.preview).mockResolvedValue({ results: [] })
    await vi.advanceTimersByTimeAsync(250)
    view.editor.value.notify = false
    expect(view.canSave.value).toBe(true)
    view.editor.value.form.value = 'not_a_terminal'
    expect(view.canSave.value).toBe(false)
    view.editor.value.form.value = 'task_complete'
    vi.mocked(sessionApi.save).mockResolvedValue(catalog)
    await view.save()
    expect(sessionApi.save).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, notify: false, revision: 0 }))
  })

  it('refreshes file activity without changing unsaved edits or replacing an edited revision', async () => {
    view.editor.value.form.field = 'payload.status'
    const saved = catalog.sources[0]!
    vi.mocked(sessionApi.list).mockResolvedValueOnce({ ...catalog, sources: [{ ...saved, files: 8 }] })
    await view.refreshStatus()
    expect(view.source.value?.files).toBe(8)
    expect(view.editor.value.form.field).toBe('payload.status')
    vi.mocked(sessionApi.list).mockResolvedValueOnce({ ...catalog, sources: [{ ...saved, revision: 1 }] })
    await view.refreshStatus()
    expect(view.problem.value).toContain('重新加载')
    expect(view.source.value?.revision).toBe(0)
    expect(view.editor.value.form.field).toBe('payload.status')
  })

  it('selects a newly granted directory and leaves it in place if the next picker is cancelled', async () => {
    vi.mocked(sessionApi.pickDirectory).mockResolvedValueOnce({ root: { id: 'desktop', path: '/desktop' } })
      .mockResolvedValueOnce({ root: null })
    await view.pickDirectory()
    await view.pickDirectory()
    expect(view.editor.value.rootId).toBe('desktop')
    expect(view.authorized.value).toBe(true)
  })
})
