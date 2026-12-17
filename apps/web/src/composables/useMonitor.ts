import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { monitorApi } from '../api/monitor'
import { useDesktopIntegrations } from './useDesktopIntegrations'
import { notificationChannels } from '../utils/notification-channels'
import { DELIVERY_LIMIT, EVENT_LIMIT, withDeliveries } from '../utils/monitor-events'
import type { ExtensionPayload, MonitorEvent, MonitorStats, NotificationSettings } from '../types/monitor'

const emptyStats = (): MonitorStats => ({
  events: 0, completed: 0, failed: 0, interrupted: 0, tool_failed: 0,
  unknown: 0, pending: 0, claimed: 0, retrying: 0, sent: 0, dead: 0,
})

export const useMonitor = () => {
  const desktop = useDesktopIntegrations()
  const stats = ref<MonitorStats>(emptyStats())
  const events = ref<MonitorEvent[]>([])
  const extensionPayload = ref<ExtensionPayload>({
    channels: [], extensions: [], sessionSources: [], otherEventCount: 0, configurableExtensions: [], visibleExtensions: [],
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
  let highestEventId = 0

  const extensions = computed(() => extensionPayload.value.extensions)
  const channels = computed(() => notificationChannels(extensionPayload.value.channels))
  const checkingChannels = ref(false)
  const channelError = ref('')
  let channelRevision = 0
  let channelRequestActive = false
  let reconnectTimer: number | undefined
  let retryDelay = 3_500

  const scheduleReconnect = () => {
    if (disposed || channelRequestActive || reconnectTimer !== undefined) return
    if (!channels.value.some(item => item.bound && item.reconnecting)) {
      retryDelay = 3_500
      return
    }
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined
      if (!disposed && !channelRequestActive && channels.value.some(item => item.reconnecting)) {
        void readChannels(false)
      }
    }, retryDelay)
    retryDelay = Math.min(retryDelay * 2, 30_000)
  }

  const readChannels = async (force: boolean) => {
    if (disposed) return
    window.clearTimeout(reconnectTimer)
    reconnectTimer = undefined
    const revision = ++channelRevision
    channelRequestActive = true
    // Only explicit checks lock the channel controls. A cold-start probe can
    // take seconds, and should not delay the dashboard or a user action.
    checkingChannels.value = force
    try {
      const result = await monitorApi.refreshChannels(force)
      if (disposed || revision !== channelRevision) return
      extensionPayload.value = { ...extensionPayload.value, channels: result }
      channelError.value = ''
    } catch {
      if (!disposed && revision === channelRevision) channelError.value = '未能更新通道状态，以下为上次结果。请重试。'
    } finally {
      if (!disposed && revision === channelRevision) {
        checkingChannels.value = false
        channelRequestActive = false
        scheduleReconnect()
      }
    }
  }
  const refreshChannels = () => readChannels(true)

  // Startup discovery is asynchronous and does not emit event notifications.
  // Read only its snapshot for a few seconds, then rely on normal polling.
  let discoveryTimer: number | undefined
  let discoveryAttempts = 0
  const scheduleDiscovery = () => {
    window.clearTimeout(discoveryTimer)
    const snapshot = extensionPayload.value
    if (snapshot.scanScope !== 'host' || snapshot.scannedAt !== null) {
      discoveryAttempts = 0
      return
    }
    if (disposed || globalThis.document?.hidden || discoveryAttempts >= 5) return
    discoveryTimer = window.setTimeout(async () => {
      if (disposed || globalThis.document?.hidden || active) return
      discoveryAttempts++
      try {
        const result = await monitorApi.extensions()
        // A newer full refresh or explicit channel check always wins.
        if (!disposed && !active && extensionPayload.value === snapshot) {
          extensionPayload.value = { ...result, channels: snapshot.channels }
        }
      } catch {
        // The normal refresh path reports persistent failures.
      }
      if (!disposed && !active) scheduleDiscovery()
    }, 750 * (discoveryAttempts + 1))
  }

  const readSnapshot = async () => {
    // An aggregate read started before or during a channel check may contain cached routes.
    const revision = channelRequestActive ? undefined : channelRevision
    try {
      const [nextStats, nextEvents, nextDeliveries, nextExtensions, nextNotificationSettings] = await Promise.all([
        monitorApi.stats(), monitorApi.events(EVENT_LIMIT), monitorApi.deliveries(DELIVERY_LIMIT), monitorApi.extensions(),
        monitorApi.notificationSettings().catch(() => notificationSettings.value),
      ])
      if (disposed) return
      stats.value = nextStats
      const enrichedEvents = withDeliveries(nextEvents, nextDeliveries)
      const visible = new Set(nextExtensions.visibleExtensions)
      // IDs increase monotonically. A page change or a delayed history row
      // must never generate a new native notification, even after long runs.
      const next = new Set<number>()
      for (const event of enrichedEvents) {
        if (eventHistoryInitialized && event.live === true && event.id > highestEventId
          && !next.has(event.id) && visible.has(event.client)) void desktop.notifyTerminalEvent(event)
        next.add(event.id)
      }
      highestEventId = Math.max(highestEventId, ...next)
      eventHistoryInitialized = true
      events.value = enrichedEvents
      if (revision === channelRevision) {
        extensionPayload.value = nextExtensions
        channelError.value = ''
        // The initial aggregate may contain only local QR bindings. Join the
        // server's in-flight connection check once, without forcing a new one.
        if (revision === 0 && nextExtensions.channels.some(channel =>
          channel.bindingMode === 'qr' && channel.bound && channel.connected === undefined,
        )) void readChannels(false)
      } else {
        extensionPayload.value = { ...nextExtensions, channels: channels.value }
      }
      scheduleReconnect()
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
      if (!disposed) scheduleDiscovery()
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
    globalThis.document?.addEventListener('visibilitychange', scheduleDiscovery)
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
    window.clearTimeout(reconnectTimer)
    globalThis.document?.removeEventListener('visibilitychange', scheduleDiscovery)
    window.clearTimeout(discoveryTimer)
    window.clearInterval(poll)
    window.clearTimeout(coalesce)
    stream?.close()
  })

  return {
    stats, events, extensions, channels, extensionPayload, notificationSettings, loading, refreshing, error, refresh, desktop,
    checkingChannels, channelError, refreshChannels,
  }
}
