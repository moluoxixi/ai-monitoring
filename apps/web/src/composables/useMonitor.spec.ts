import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MonitorEvent } from '../types/monitor'
import { useMonitor } from './useMonitor'

const hooks = vi.hoisted(() => ({
  mount: vi.fn<(callback: () => void) => void>(),
  unmount: vi.fn<(callback: () => void) => void>(),
  events: vi.fn<() => Promise<MonitorEvent[]>>(),
  notify: vi.fn(),
}))

vi.mock('vue', async importOriginal => ({
  ...await importOriginal<typeof import('vue')>(), onMounted: hooks.mount, onBeforeUnmount: hooks.unmount,
}))
vi.mock('./useDesktopIntegrations', () => ({ useDesktopIntegrations: () => ({ notifyTerminalEvent: hooks.notify }) }))
vi.mock('../api/monitor', () => ({
  monitorApi: {
    stats: async () => ({}),
    events: hooks.events,
    extensions: async () => ({ visibleExtensions: ['codex-cli'] }),
    notificationSettings: async () => ({}),
    deliveries: async () => [],
  },
}))

class Stream {
  static current: Stream
  onopen?: () => void
  onmessage?: () => void
  onerror?: () => void
  close = vi.fn()
  constructor(readonly url: string) { Stream.current = this }
}
const event = (id: number, client = 'codex-cli') => ({ id, client } as MonitorEvent)
const start = () => {
  const monitor = useMonitor()
  hooks.mount.mock.calls[0]![0]()
  return monitor
}
const stop = () => hooks.unmount.mock.calls[0]![0]()

describe('monitor refresh signals', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval })
    vi.stubGlobal('EventSource', Stream)
    hooks.events.mockResolvedValue([event(1)])
  })
  afterEach(() => {
    vi.resetAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('combines a burst into one read without delaying the leading window', async () => {
    start()
    const stream = Stream.current
    expect(stream.url).toBe('/api/events/changes')
    stream.onopen!()
    await vi.advanceTimersByTimeAsync(80)
    stream.onmessage!()
    stream.onmessage!()
    expect(hooks.events).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(20)
    expect(hooks.events).toHaveBeenCalledTimes(2)
    expect(hooks.notify).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(44_900)
    expect(hooks.events).toHaveBeenCalledTimes(3)
    stream.onerror!()
    await vi.advanceTimersByTimeAsync(10_000)
    stream.onerror!() // Repeated failures must not postpone fallback polling.
    await vi.advanceTimersByTimeAsync(5_000)
    expect(hooks.events).toHaveBeenCalledTimes(4)
    stream.onopen!()
    await vi.advanceTimersByTimeAsync(100)
    expect(hooks.events).toHaveBeenCalledTimes(5)
    stop()
  })

  it('queues a trailing snapshot during a slow refresh and notifies only once per visible event', async () => {
    const monitor = start()
    await vi.advanceTimersByTimeAsync(0)
    let finish!: (events: MonitorEvent[]) => void
    hooks.events.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue([event(3), event(2), event(2), event(1), event(4, 'hidden')])
    Stream.current.onmessage!()
    await vi.advanceTimersByTimeAsync(100)
    const manual = monitor.refresh()
    Stream.current.onmessage!()
    await vi.advanceTimersByTimeAsync(150)
    expect(hooks.events).toHaveBeenCalledTimes(2)
    expect(monitor.refreshing.value).toBe(true)
    finish([event(2), event(1)])
    await manual
    expect(hooks.events).toHaveBeenCalledTimes(3)
    expect(monitor.events.value[0]?.id).toBe(3)
    expect(monitor.refreshing.value).toBe(false)
    expect(hooks.notify.mock.calls.map(([item]) => item.id)).toEqual([2, 3])
    stop()
  })

  it('closes the stream, cancels timers and drops late responses on unmount', async () => {
    const monitor = start()
    await vi.advanceTimersByTimeAsync(0)
    hooks.events.mockResolvedValue([event(2)])
    const manual = monitor.refresh(true)
    Stream.current.onmessage!()
    stop()
    await manual
    await vi.advanceTimersByTimeAsync(60_000)
    expect(Stream.current.close).toHaveBeenCalledOnce()
    expect(hooks.events).toHaveBeenCalledTimes(2)
    expect(hooks.notify).not.toHaveBeenCalled()
    expect(monitor.events.value[0]?.id).toBe(1)
  })

  it('retains fallback polling without EventSource', async () => {
    vi.stubGlobal('EventSource', undefined)
    start()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(hooks.events).toHaveBeenCalledTimes(2)
    stop()
  })
})
