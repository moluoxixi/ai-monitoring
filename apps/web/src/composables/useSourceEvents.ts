import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import { monitorApi } from '../api/monitor'
import type { MonitorEvent } from '../types/monitor'
import type { EventSourceOption } from '../utils/extension-selection'
import { DELIVERY_LIMIT, EVENT_LIMIT, withDeliveries } from '../utils/monitor-events'

// A quiet source may have no rows in the global recent window. Load its own
// window on demand, separate from the live events that drive desktop alerts.
export const useSourceEvents = (recent: Ref<MonitorEvent[]>, selected: Ref<EventSourceOption | undefined>) => {
  const pageVisible = ref(!globalThis.document?.hidden)
  const visibilityChanged = () => { pageVisible.value = !document.hidden }
  globalThis.document?.addEventListener('visibilitychange', visibilityChanged)
  onScopeDispose(() => globalThis.document?.removeEventListener('visibilitychange', visibilityChanged))

  const local = computed(() => {
    const key = selected.value?.key
    return key ? recent.value.filter(event => event.client === key) : recent.value
  })
  const requestKey = computed(() => {
    const item = selected.value
    return item && local.value.length < Math.min(item.event_count, EVENT_LIMIT) ? item.key : ''
  })
  const history = ref<MonitorEvent[]>()
  const error = ref('')
  const loading = ref(false)
  watch([requestKey, recent, pageVisible], async ([key, , visible], [previous], onCleanup) => {
    if (key !== previous || !key) history.value = undefined
    error.value = ''
    loading.value = false
    if (!key || !visible) return
    let current = true
    onCleanup(() => { current = false })
    loading.value = !history.value
    try {
      const [events, deliveries] = await Promise.all([
        monitorApi.events(EVENT_LIMIT, key), monitorApi.deliveries(DELIVERY_LIMIT, key),
      ])
      if (current) history.value = withDeliveries(events, deliveries)
    } catch {
      if (current) error.value = '此来源的记录加载失败，请刷新重试。'
    } finally {
      if (current) loading.value = false
    }
  }, { immediate: true })

  return { events: computed(() => history.value ?? local.value), error, loading }
}
