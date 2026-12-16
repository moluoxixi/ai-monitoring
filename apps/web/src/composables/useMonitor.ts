import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { monitorApi } from '../api/monitor'
import { useDesktopIntegrations } from './useDesktopIntegrations'
import type { Delivery, ExtensionPayload, MonitorEvent, MonitorStats, NotificationSettings } from '../types/monitor'

const emptyStats = (): MonitorStats => ({
  events: 0, completed: 0, failed: 0, interrupted: 0, tool_failed: 0,
  unknown: 0, pending: 0, claimed: 0, retrying: 0, sent: 0, dead: 0,
})

export const useMonitor = () => {
  const desktop = useDesktopIntegrations()
  const stats = ref<MonitorStats>(emptyStats())
  const events = ref<MonitorEvent[]>([])
  const extensionPayload = ref<ExtensionPayload>({
    channels: [], extensions: [], configurableExtensions: [], visibleExtensions: [],
    visibleEventCount: 0, scanScope: 'unsupported', scanStatus: 'unavailable', scannedAt: null,
    device: { os: 'other', label: '未知设备', container: false },
  })
  const notificationSettings = ref<NotificationSettings>({ taskLimit: 100, resultLimit: 2000 })
  const loading = ref(true)
  const refreshing = ref(false)
  const error = ref('')
  let poll: number | undefined
  let coalesce: number | undefined
  let stream: EventSource | undefined
  let connected = false
  let disposed = false
  let active: Promise<void> | undefined
  let queued = false
  let eventHistoryInitialized = false
  const seenEventIds = new Set<number>()

  const extensions = computed(() => extensionPayload.value.extensions)
  const channels = computed(() => extensionPayload.value.channels)

  const readSnapshot = async () => {
    try {
      const [nextStats, nextEvents, nextDeliveries, nextExtensions, nextNotificationSettings] = await Promise.all([
        monitorApi.stats(), monitorApi.events(100), monitorApi.deliveries(200), monitorApi.extensions(),
        monitorApi.notificationSettings().catch(() => notificationSettings.value),
      ])
      if (disposed) return
      stats.value = nextStats
      const deliveryByEvent = new Map<number, Delivery[]>()
      for (const delivery of nextDeliveries) {
        deliveryByEvent.set(delivery.event_id, [...(deliveryByEvent.get(delivery.event_id) || []), delivery])
      }
      const enrichedEvents = nextEvents.map(event => {
        const deliveries = deliveryByEvent.get(event.id) || []
        const deliveryState = deliveries.some(item => item.state === 'dead') ? 'dead'
          : deliveries.some(item => item.state === 'retrying') ? 'retrying'
            : deliveries.some(item => item.state === 'claimed') ? 'claimed'
            : deliveries.some(item => item.state === 'pending') ? 'pending'
              : deliveries.length && deliveries.every(item => item.state === 'sent') ? 'sent' : 'not_configured'
        const deliveryTime = deliveries
          .map(item => item.sent_at || item.next_attempt_at)
          .filter((value): value is string => Boolean(value))
          .sort().at(-1) || null
        return {
          ...event,
          deliveries,
          delivery_state: deliveryState,
          delivery_time: deliveryTime,
        }
      })
      const visible = new Set(nextExtensions.visibleExtensions)
      for (const event of enrichedEvents) {
        if (eventHistoryInitialized && !seenEventIds.has(event.id) && visible.has(event.client)) {
          void desktop.notifyTerminalEvent(event)
        }
        seenEventIds.add(event.id)
      }
      if (seenEventIds.size > 1000) {
        seenEventIds.clear()
        enrichedEvents.forEach(event => seenEventIds.add(event.id))
      }
      eventHistoryInitialized = true
      events.value = enrichedEvents
      extensionPayload.value = nextExtensions
      notificationSettings.value = nextNotificationSettings
      error.value = ''
    } catch (reason) {
      if (!disposed) error.value = reason instanceof Error ? reason.message : '数据加载失败'
    } finally {
      if (!disposed) loading.value = false
    }
  }

  // Serialise manual, periodic and live updates. A change during a read needs one more snapshot.
  const drain = async () => {
    try {
      do {
        queued = false
        await readSnapshot()
      } while (queued && !disposed)
    } finally {
      active = undefined
      refreshing.value = false
    }
  }
  const refresh = (quiet = false) => {
    if (disposed) return Promise.resolve()
    window.clearTimeout(coalesce)
    coalesce = undefined
    if (!quiet) refreshing.value = true
    if (active) queued = true
    else active = drain()
    return active
  }

  // The stream carries invalidation signals only. Always use the authenticated API for content.
  const signal = () => {
    if (!disposed && coalesce === undefined) {
      coalesce = window.setTimeout(() => void refresh(true), 100)
    }
  }
  const setPolling = (online: boolean) => {
    if (disposed || (poll !== undefined && connected === online)) return
    connected = online
    window.clearInterval(poll)
    poll = window.setInterval(() => void refresh(true), online ? 45_000 : 15_000)
  }

  onMounted(() => {
    void refresh()
    setPolling(false)
    if (typeof EventSource === 'undefined') return
    try {
      stream = new EventSource('/api/events/changes')
      stream.onopen = () => {
        setPolling(true)
        signal() // Catch up across the initial connection gap and every reconnect.
      }
      stream.onmessage = signal
      stream.onerror = () => setPolling(false)
    } catch {
      // Some webviews disallow EventSource. Polling remains active.
    }
  })
  onBeforeUnmount(() => {
    disposed = true
    window.clearInterval(poll)
    window.clearTimeout(coalesce)
    stream?.close()
  })

  return { stats, events, extensions, channels, extensionPayload, notificationSettings, loading, refreshing, error, refresh, desktop }
}
