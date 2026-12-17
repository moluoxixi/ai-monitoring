import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import type { MonitorEvent } from '../types/monitor'
import type { EventSourceOption } from '../utils/extension-selection'
import { monitorApi } from '../api/monitor'
import { useSourceEvents } from './useSourceEvents'

vi.mock('../api/monitor', () => ({ monitorApi: { events: vi.fn(), deliveries: vi.fn() } }))

const event = (id: number, client = 'codex-cli'): MonitorEvent => ({
  id, client, source_event_id: String(id), source: 'mock', kind: 'task_complete', status: 'completed',
  title: 'mock', message: 'mock', error_code: null, metadata: {}, created_at: '',
})
const client = (key: string) => ({ key, label: key, event_count: 1 })
const setup = () => {
  const scope = effectScope()
  const recent = ref([event(2)])
  const selected = ref<EventSourceOption>()
  const result = scope.run(() => useSourceEvents(recent, selected))!
  return { scope, recent, selected, ...result }
}

describe('recorded source events', () => {
  afterEach(() => {
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  })

  it('loads an older source on demand without replacing the live event stream', async () => {
    vi.mocked(monitorApi.events).mockResolvedValue([event(1, 'other')])
    vi.mocked(monitorApi.deliveries).mockResolvedValue([{
      id: 1, event_id: 1, channel: 'demo', state: 'sent', attempts: 1,
      next_attempt_at: '', last_error: null, sent_at: '2026-05-03',
    }])
    const { scope, selected, events, recent } = setup()
    selected.value = client('codex-cli')
    await nextTick()
    expect(monitorApi.events).not.toHaveBeenCalled()
    selected.value = client('other')
    await vi.waitFor(() => expect(events.value[0]?.delivery_state).toBe('sent'))
    expect(monitorApi.events).toHaveBeenCalledWith(100, 'other')
    expect(monitorApi.deliveries).toHaveBeenCalledWith(200, 'other')
    expect(recent.value.map(item => item.id)).toEqual([2])
    selected.value = undefined
    await nextTick()
    expect(events.value.map(item => item.id)).toEqual([2])
    scope.stop()
  })

  it('ignores a late response after the user changes sources', async () => {
    let finish!: (events: MonitorEvent[]) => void
    vi.mocked(monitorApi.events).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    vi.mocked(monitorApi.deliveries).mockResolvedValue([])
    const { scope, selected, events } = setup()
    selected.value = client('other')
    await nextTick()
    selected.value = client('codex-cli')
    await nextTick()
    finish([event(1, 'other')])
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(events.value.map(item => item.client)).toEqual(['codex-cli'])
    scope.stop()
  })

  it('pauses hidden source reads and reports failures without changing preferences', async () => {
    const page = Object.assign(new EventTarget(), { hidden: true })
    vi.stubGlobal('document', page)
    vi.mocked(monitorApi.events).mockRejectedValue(new Error('mock'))
    const { scope, selected, error } = setup()
    selected.value = client('other')
    await nextTick()
    expect(monitorApi.events).not.toHaveBeenCalled()
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(error.value).toContain('加载失败'))
    scope.stop()
  })
})
