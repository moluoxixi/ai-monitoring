import { computed, onScopeDispose, reactive, ref, shallowRef, watch, type Ref } from 'vue'
import { codexHistoryApi } from '../api/codex-history'
import type { CodexSessionsPage, CodexTasksPage } from '../types/codex-history'
import type { MonitorEvent } from '../types/monitor'

const useHistoryPage = <T extends CodexSessionsPage | CodexTasksPage>(
  key: Ref<string | undefined>,
  visible: Ref<boolean>,
  limit: number,
  read: (id: string, offset: number, limit: number, signal: AbortSignal) => Promise<T>,
) => {
  const page = ref(1)
  const result = shallowRef<T>()
  const loading = ref(false)
  const error = ref(false)
  let refresh = () => {}

  watch(key, () => { page.value = 1 }, { flush: 'sync' })
  watch([key, page, visible], ([id, current, shown], [oldId, previous], cleanup) => {
    if (id !== oldId || current !== previous) result.value = undefined
    error.value = false
    loading.value = false
    refresh = () => {}
    if (id === undefined || !shown) return

    const request = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let queued = false
    cleanup(() => {
      request.abort()
      clearTimeout(timer)
    })

    refresh = async () => {
      if (loading.value) {
        queued = true
        return
      }
      clearTimeout(timer)
      loading.value = true
      try {
        const next = await read(id, (current - 1) * limit, limit, request.signal)
        if (request.signal.aborted) return
        const lastPage = Math.max(1, Math.ceil(next.total / limit))
        if (current > lastPage) {
          queued = false
          page.value = lastPage
          return
        }
        result.value = next
        error.value = false
        if ('indexing' in next && next.indexing) timer = setTimeout(refresh, 2000)
      } catch {
        if (!request.signal.aborted) {
          // Access may have been revoked since the previous snapshot.
          result.value = undefined
          error.value = true
        }
      } finally {
        if (!request.signal.aborted) {
          loading.value = false
          if (queued) {
            queued = false
            refresh()
          }
        }
      }
    }
    refresh()
  }, { immediate: true })

  return reactive({ page, result, limit, loading, error, refresh: () => refresh() })
}

// The live snapshot is only an invalidation signal. History never enters the
// event stream, even when a task has a matching delivery record.
export const useCodexHistory = (recent: Ref<MonitorEvent[]>, active: Ref<boolean>) => {
  const query = ref('')
  const search = ref('')
  const threadId = ref<string>()
  const pageVisible = ref(!globalThis.document?.hidden)
  const visible = computed(() => pageVisible.value && active.value)
  const visibilityChanged = () => { pageVisible.value = !document.hidden }
  globalThis.document?.addEventListener('visibilitychange', visibilityChanged)
  onScopeDispose(() => globalThis.document?.removeEventListener('visibilitychange', visibilityChanged))

  watch(query, (text, _, cleanup) => {
    const timer = setTimeout(() => { search.value = text.trim() }, text.trim() ? 250 : 0)
    cleanup(() => clearTimeout(timer))
  })

  const sessions = useHistoryPage(search, visible, 20, codexHistoryApi.sessions)
  const tasks = useHistoryPage(threadId, visible, 10, codexHistoryApi.tasks)
  // Several files can share a thread ID. The first response can cover only
  // some of its turns until the cold index completes.
  watch(() => sessions.result?.indexing, (indexing, previous) => {
    if (previous && indexing === false) tasks.refresh()
  })
  watch(recent, () => {
    sessions.refresh()
    tasks.refresh()
  })

  return { query, search, threadId, sessions, tasks }
}
