import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelStatus, ExtensionPayload, MonitorEvent } from '../types/monitor'
import { useMonitor } from './useMonitor'

const hooks = vi.hoisted(() => ({
  mount: vi.fn<(callback: () => void) => void>(),
  unmount: vi.fn<(callback: () => void) => void>(),
  extensions: vi.fn<() => Promise<Partial<ExtensionPayload>>>(),
  events: vi.fn<() => Promise<MonitorEvent[]>>(),
  notify: vi.fn(),
  refreshChannels: vi.fn<(force: boolean) => Promise<ChannelStatus[]>>(),
}))

vi.mock('vue', async importOriginal => ({
  ...await importOriginal<typeof import('vue')>(), onMounted: hooks.mount, onBeforeUnmount: hooks.unmount,
}))
vi.mock('./useDesktopIntegrations', () => ({ useDesktopIntegrations: () => ({ notifyTerminalEvent: hooks.notify }) }))
vi.mock('../api/monitor', () => ({
  monitorApi: {
    stats: async () => ({}),
    events: hooks.events,
    refreshChannels: hooks.refreshChannels,
    extensions: hooks.extensions,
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
const event = (id: number, client = 'codex-cli') => ({ id, client, live: true } as MonitorEvent)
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
    hooks.extensions.mockResolvedValue({ visibleExtensions: ['codex-cli'], channels: [] })
  })
  afterEach(() => {
    vi.resetAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('rechecks reconnecting accounts without blocking actions and stops when ready', async () => {
    const qq = { id: 'openclaw-qq', bindingMode: 'qr', bound: true, reconnecting: true, connected: false } as ChannelStatus
    hooks.extensions.mockResolvedValue({ visibleExtensions: [], channels: [qq] })
    hooks.refreshChannels.mockResolvedValueOnce([{ ...qq, connected: true, reconnecting: false }])
    const monitor = start()
    await vi.advanceTimersByTimeAsync(3_499)
    expect(hooks.refreshChannels).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(hooks.refreshChannels).toHaveBeenCalledWith(false)
    expect(monitor.checkingChannels.value).toBe(false)
    expect(monitor.channels.value[0]?.connected).toBe(true)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(hooks.refreshChannels).toHaveBeenCalledOnce()
    stop()
  })

  it('never alerts on history first seen after a refresh or a resurfacing older ID', async () => {
    const monitor = start()
    await vi.advanceTimersByTimeAsync(0)
    hooks.events.mockResolvedValue([{ ...event(8), live: false }, event(1)])
    await monitor.refresh()
    expect(hooks.notify).not.toHaveBeenCalled()
    hooks.events.mockResolvedValue([event(10), event(7)])
    await monitor.refresh()
    await monitor.refresh()
    expect(hooks.notify).toHaveBeenCalledOnce()
    expect(hooks.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 10 }))
    stop()
  })

  it('refreshes startup discovery without an event or a second full snapshot', async () => {
    const pending = { scanScope: 'host', scannedAt: null, channels: [], visibleExtensions: ['codex-cli'] }
    hooks.extensions.mockResolvedValueOnce(pending)
      .mockResolvedValue({ ...pending, scannedAt: '2026-01-02', visibleExtensions: ['codex-desktop'] })
    const monitor = start()
    await vi.advanceTimersByTimeAsync(900)
    expect(monitor.extensionPayload.value.visibleExtensions).toEqual(['codex-desktop'])
    await vi.advanceTimersByTimeAsync(12_000)
    expect(hooks.extensions).toHaveBeenCalledTimes(2)
    expect(hooks.events).toHaveBeenCalledOnce()
    expect(hooks.notify).not.toHaveBeenCalled()
    stop()
  })

  it('pauses discovery while hidden and stops follow-up reads after a bounded number of attempts', async () => {
    const page = Object.assign(new EventTarget(), { hidden: true })
    vi.stubGlobal('document', page)
    hooks.extensions.mockResolvedValue({ scanScope: 'host', scannedAt: null, channels: [], visibleExtensions: [] })
    start()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(hooks.extensions).toHaveBeenCalledOnce()
    page.hidden = false
    page.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(13_000)
    expect(hooks.extensions).toHaveBeenCalledTimes(6)
    stop()
    page.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(hooks.extensions).toHaveBeenCalledTimes(6)
  })

  it('does not replace a manual rescan with a stale discovery read', async () => {
    const pending = { scanScope: 'host', scannedAt: null, channels: [], visibleExtensions: [] }
    let complete!: (snapshot: Partial<ExtensionPayload>) => void
    hooks.extensions.mockResolvedValueOnce(pending)
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
      .mockResolvedValue({ ...pending, scannedAt: '2026-01-02' })
    const monitor = start()
    await vi.advanceTimersByTimeAsync(900)
    await monitor.refresh()
    complete(pending)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(monitor.extensionPayload.value.scannedAt).toBe('2026-01-02')
    expect(hooks.extensions).toHaveBeenCalledTimes(3)
    stop()
  })

  it('does not poll discovery in a container', async () => {
    hooks.extensions.mockResolvedValue({ scanScope: 'unsupported', scannedAt: null, channels: [], visibleExtensions: [] })
    start()
    await vi.advanceTimersByTimeAsync(14_000)
    expect(hooks.extensions).toHaveBeenCalledOnce()
    stop()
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

  it('renders local QR bindings immediately and joins the startup probe once without blocking controls', async () => {
    const local: ChannelStatus = { id: 'openclaw-qq', label: 'QQ', bindingMode: 'qr', bound: true, error: false }
    const ready = { ...local, connected: true, deliverable: true }
    hooks.extensions.mockResolvedValue({ channels: [local], visibleExtensions: [] })
    let finish!: (routes: ChannelStatus[]) => void
    hooks.refreshChannels.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const monitor = start()
    await vi.advanceTimersByTimeAsync(0)
    expect(monitor.loading.value).toBe(false)
    expect(monitor.checkingChannels.value).toBe(false)
    expect(monitor.channels.value).toEqual([local])
    expect(hooks.refreshChannels).toHaveBeenCalledWith(false)
    await monitor.refresh(true)
    expect(hooks.refreshChannels).toHaveBeenCalledOnce()
    finish([ready])
    await vi.advanceTimersByTimeAsync(0)
    expect(monitor.channels.value).toEqual([ready])
    expect(monitor.error.value).toBe('')
    stop()
  })

  it('lets explicit refresh supersede a slow startup probe', async () => {
    const local: ChannelStatus = { id: 'openclaw-qq', label: 'QQ', bindingMode: 'qr', bound: true, error: false }
    hooks.extensions.mockResolvedValue({ channels: [local], visibleExtensions: [] })
    let finish!: (routes: ChannelStatus[]) => void
    hooks.refreshChannels.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce([{ ...local, connected: true }])
    const monitor = start()
    await vi.advanceTimersByTimeAsync(0)
    await monitor.refreshChannels()
    finish([{ ...local, connected: false }])
    await vi.advanceTimersByTimeAsync(0)
    expect(hooks.refreshChannels.mock.calls).toEqual([[false], [true]])
    expect(monitor.channels.value[0]?.connected).toBe(true)
    stop()
  })

  it('does not repeat a resolved or unbound connection check', async () => {
    const local: ChannelStatus = { id: 'openclaw-qq', label: 'QQ', bindingMode: 'qr', bound: false, error: false }
    hooks.extensions.mockResolvedValue({ channels: [local, { ...local, bound: true, connected: false }], visibleExtensions: [] })
    start()
    await vi.advanceTimersByTimeAsync(16_000)
    expect(hooks.refreshChannels).not.toHaveBeenCalled()
    stop()
  })

  it('keeps the latest explicit channel check across late or failing refreshes', async () => {
    const monitor = start()
    await vi.advanceTimersByTimeAsync(0)
    const route: ChannelStatus = { id: 'openclaw-qq', label: 'QQ', bindingMode: 'qr', bound: true, error: false }
    let finishRead!: (events: MonitorEvent[]) => void
    let finishCheck!: (channels: ChannelStatus[]) => void
    hooks.events.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
    hooks.refreshChannels.mockImplementationOnce(() => new Promise(resolve => { finishCheck = resolve }))
      .mockResolvedValueOnce([route])
    const snapshot = monitor.refresh()
    const older = monitor.refreshChannels()
    await monitor.refreshChannels()
    finishCheck([])
    finishRead([event(2)])
    await Promise.all([snapshot, older])
    expect(monitor.events.value[0]?.id).toBe(2)
    expect(monitor.channels.value).toEqual([route])
    expect(monitor.checkingChannels.value).toBe(false)
    hooks.refreshChannels.mockRejectedValueOnce(new Error('offline'))
    await monitor.refreshChannels()
    expect(monitor.channels.value).toEqual([route])
    expect(monitor.channelError.value).toContain('上次结果')
    stop()
  })

  it('retains fallback polling without EventSource', async () => {
    vi.stubGlobal('EventSource', undefined)
    start()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(hooks.events).toHaveBeenCalledTimes(2)
    stop()
  })
})
