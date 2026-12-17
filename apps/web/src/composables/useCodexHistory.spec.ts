import { effectScope, nextTick, ref } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CodexSession, CodexTask } from '../types/codex-history'
import type { MonitorEvent } from '../types/monitor'
import { useCodexHistory } from './useCodexHistory'

const created = '2026-01-01T10:00:00Z'
const session = (thread_id: string): CodexSession => ({
  thread_id, client: 'codex-cli', task_count: 11, updated_at: created,
  task_summary: '同名会话', latest_status: 'completed',
})
const task = (turn_id: string): CodexTask => ({
  turn_id, event_id: null, task_summary: '安装前的任务', status: 'completed', created_at: created,
  answer_text: '早期结果', failure_message: '', error_code: null,
})
const list = (sessions: CodexSession[], total = sessions.length, indexing = false) => Response.json({
  items: sessions, offset: 0, limit: 20, has_more: total > 20, total, diagnostic: '', indexing,
})
const detail = (id: string, turnId: string) => Response.json({
  session: session(id), items: [task(turnId)], total: 11, offset: 0, limit: 10, has_more: true,
})
const request = vi.fn<typeof fetch>()
const page = Object.assign(new EventTarget(), { hidden: false })
const start = () => {
  const scope = effectScope()
  const recent = ref<MonitorEvent[]>([])
  const active = ref(true)
  const history = scope.run(() => useCodexHistory(recent, active))!
  return { ...history, active, recent, scope }
}
const flush = async (delay = 0) => {
  await nextTick()
  await vi.advanceTimersByTimeAsync(delay)
}

describe('read-only Codex history', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    page.hidden = false
    vi.stubGlobal('document', page)
    vi.stubGlobal('fetch', request)
  })
  afterEach(() => {
    // History requests must never post, enqueue a delivery, or change settings.
    for (const [url, options] of request.mock.calls) {
      expect(String(url)).toMatch(/^\/api\/sessions\/codex[/?]/)
      expect(options?.method || 'GET').toBe('GET')
      expect(options?.credentials).toBe('same-origin')
    }
    vi.unstubAllGlobals()
    vi.resetAllMocks()
    vi.useRealTimers()
  })

  it('pages beyond the event window without opening conversations, then loads only the selected thread', async () => {
    const empty = { ...session('empty'), task_summary: '', task_count: 0, latest_status: null }
    request.mockResolvedValueOnce(list([session('a'), session('b'), empty], 143))
      .mockResolvedValueOnce(list([session('before-install')], 143))
      .mockResolvedValueOnce(detail('before-install', 'turn-11'))
      .mockResolvedValueOnce(detail('before-install', 'turn-1'))
    const { sessions, tasks, threadId, recent, scope } = start()
    await flush()
    expect(sessions.result?.items.map(item => item.thread_id)).toEqual(['a', 'b', 'empty'])
    expect(tasks.result).toBeUndefined()
    expect(request).toHaveBeenCalledTimes(1)
    sessions.page = 8
    await flush()
    expect(request.mock.calls[1]?.[0]).toBe('/api/sessions/codex?limit=20&offset=140&q=')
    threadId.value = sessions.result!.items[0]!.thread_id
    await flush()
    expect(tasks.result?.items[0]?.answer_text).toBe('早期结果')
    tasks.page = 2
    await flush()
    expect(request.mock.calls[3]?.[0]).toBe('/api/sessions/codex/before-install?limit=10&offset=10')
    expect(tasks.result?.items[0]?.turn_id).toBe('turn-1')
    threadId.value = undefined
    await flush()
    expect(tasks.result).toBeUndefined()
    expect(tasks.page).toBe(1)
    expect(sessions.page).toBe(8)
    expect(recent.value).toEqual([])
    scope.stop()
  })

  it('debounces server-side search, resets pagination and ignores a late previous result', async () => {
    let finish!: (response: Response) => void
    request.mockResolvedValueOnce(list([session('new')], 144))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(list([session('found')]))
    const { query, sessions, scope } = start()
    await flush()
    sessions.page = 7
    await flush()
    query.value = ' old'
    await flush(100)
    query.value = ' 早期 & + '
    await flush(249)
    expect(request).toHaveBeenCalledTimes(2)
    await flush(1)
    expect(sessions.page).toBe(1)
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    expect(request.mock.calls[2]?.[0]).toBe('/api/sessions/codex?limit=20&offset=0&q=' + encodeURIComponent('早期 & +'))
    finish(list([session('late')]))
    await flush()
    expect(sessions.result?.items[0]?.thread_id).toBe('found')
    scope.stop()
  })

  it('discards stale details on thread changes, revoked access and close', async () => {
    let finish!: (response: Response) => void
    request.mockResolvedValueOnce(list([session('old'), session('current')]))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(detail('current', 'new'))
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(detail('current', 'recovered'))
    const { threadId, tasks, scope } = start()
    await flush()
    threadId.value = 'old'
    await flush()
    threadId.value = 'current'
    await flush()
    finish(detail('old', 'late'))
    await flush()
    expect(tasks.result?.session.thread_id).toBe('current')
    tasks.refresh()
    await flush()
    expect(tasks.error).toBe(true)
    expect(tasks.result).toBeUndefined()
    tasks.refresh()
    await flush()
    expect(tasks.result?.items[0]?.turn_id).toBe('recovered')
    expect(tasks.error).toBe(false)
    threadId.value = undefined
    await flush()
    expect(tasks.result).toBeUndefined()
    scope.stop()
  })

  it('updates partial indexes without any live events and pauses background reads', async () => {
    request.mockResolvedValueOnce(list([], 0, true))
      .mockResolvedValueOnce(list([session('available')], 1, true))
      .mockResolvedValueOnce(list([session('new'), session('available')]))
    const { recent, sessions, scope } = start()
    await flush(2000)
    expect(sessions.result?.items[0]?.thread_id).toBe('available')
    page.hidden = true
    page.dispatchEvent(new Event('visibilitychange'))
    recent.value = []
    await flush(10_000)
    expect(request).toHaveBeenCalledTimes(2)
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    await flush(10_000)
    expect(request).toHaveBeenCalledTimes(3)
    expect(sessions.result?.total).toBe(2)
    expect(recent.value).toEqual([])
    scope.stop()
  })

  it('refetches a selected thread when other files for that ID finish indexing', async () => {
    request.mockResolvedValueOnce(list([session('a')], 1, true))
      .mockResolvedValueOnce(detail('a', 'partial'))
      .mockResolvedValueOnce(list([session('a')]))
      .mockResolvedValueOnce(detail('a', 'complete'))
    const { threadId, tasks, scope } = start()
    await flush()
    threadId.value = 'a'
    await flush()
    expect(tasks.result?.items[0]?.turn_id).toBe('partial')
    await flush(2000)
    expect(tasks.result?.items[0]?.turn_id).toBe('complete')
    scope.stop()
  })

  it('retains search and page when visiting live events, reconciling a shorter archive on return', async () => {
    request.mockResolvedValueOnce(list([session('a')], 130))
      .mockResolvedValueOnce(list([session('b')], 130))
      .mockResolvedValueOnce(list([session('c')], 130))
      .mockResolvedValueOnce(list([], 22))
      .mockResolvedValueOnce(list([session('d')], 22))
    const { query, sessions, active, recent, scope } = start()
    await flush()
    query.value = 'query'
    await flush(250)
    sessions.page = 7
    await flush()
    active.value = false
    await flush()
    recent.value = []
    await flush()
    expect(request).toHaveBeenCalledTimes(3)
    active.value = true
    await flush()
    expect(request.mock.calls[3]?.[0]).toBe('/api/sessions/codex?limit=20&offset=120&q=query')
    expect(sessions.page).toBe(2)
    expect(sessions.result?.items[0]?.thread_id).toBe('d')
    scope.stop()
  })

  it('coalesces snapshot changes during a slow read and cancels scheduled work on disposal', async () => {
    let finish!: (response: Response) => void
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(list([session('latest')], 1, true))
    const { query, sessions, recent, scope } = start()
    recent.value = []
    await flush()
    recent.value = []
    await flush()
    expect(request).toHaveBeenCalledTimes(1)
    finish(list([session('older')]))
    await flush()
    expect(sessions.result?.items[0]?.thread_id).toBe('latest')
    query.value = 'discard'
    await nextTick()
    scope.stop()
    await flush(5000)
    expect(request).toHaveBeenCalledTimes(2)
  })
})
