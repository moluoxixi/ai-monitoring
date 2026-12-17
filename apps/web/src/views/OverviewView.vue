<script setup lang="ts">
import { computed, ref, toRef, watch } from 'vue'
import { Bell, ChatLineSquare, Search } from '@element-plus/icons-vue'
import { monitorApi } from '../api/monitor'
import type { ExtensionPayload, MonitorEvent } from '../types/monitor'
import CodexHistory from '../components/overview/CodexHistory.vue'
import MessageFeed from '../components/overview/MessageFeed.vue'
import OverviewSummary from '../components/overview/OverviewSummary.vue'
import TaskDetailDialog from '../components/overview/TaskDetailDialog.vue'
import { useSourceEvents } from '../composables/useSourceEvents'
import { filterEventsByVisibleKeys, filterExtensionsByKeys, getRecordedSources } from '../utils/extension-selection'
import { EVENT_LIMIT } from '../utils/monitor-events'

const props = defineProps<{ events: MonitorEvent[]; payload: ExtensionPayload; recordedCount: number }>()
const tab = ref<'sessions' | 'events'>('sessions')
const query = ref('')
const scope = ref<'selected' | 'recorded'>('selected')
const extension = ref('')
const status = ref('all')
const selectedEvent = ref<MonitorEvent | null>(null)
const detailError = ref('')
const detailLoading = ref(false)
const recorded = computed(() => getRecordedSources(props.payload.extensions, props.payload.otherEventCount))
const displayed = computed(() => scope.value === 'recorded'
  ? recorded.value : filterExtensionsByKeys(props.payload.extensions, props.payload.visibleExtensions))
const selected = computed(() => displayed.value.find(item => item.key === extension.value))
const count = computed(() => scope.value === 'recorded' ? props.recordedCount : props.payload.visibleEventCount)
const activeSource = computed(() => tab.value === 'events' ? selected.value : undefined)
const { events, error, loading } = useSourceEvents(toRef(props, 'events'), activeSource)

watch(scope, () => { extension.value = '' })
watch(displayed, () => { if (!selected.value) extension.value = '' })

const selectEvent = async (event: MonitorEvent) => {
  selectedEvent.value = event
  detailError.value = ''
  detailLoading.value = true
  try {
    const detail = await monitorApi.event(event.id)
    if (selectedEvent.value?.id === event.id) selectedEvent.value = detail
  } catch {
    if (selectedEvent.value?.id === event.id) detailError.value = '暂时无法加载详情，请稍后重试。'
  } finally {
    if (selectedEvent.value?.id === event.id) detailLoading.value = false
  }
}

const statusOptions = [
  { value: 'all', label: '全部状态' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'tool_failed', label: '调用错误' },
  { value: 'interrupted', label: '已中断' },
]

const visibleEvents = computed(() => {
  const needle = query.value.trim().toLowerCase()
  const rows = scope.value === 'recorded' ? events.value : filterEventsByVisibleKeys(events.value, props.payload.visibleExtensions)
  return rows.filter((event) => {
    if (status.value !== 'all' && event.status !== status.value) return false
    if (!needle) return true
    return [event.title, event.message, String(event.metadata.task_summary || ''), event.client, event.kind, event.error_code || '']
      .some(value => value.toLowerCase().includes(needle))
  })
})
const emptyText = computed(() => {
  if (query.value.trim() || status.value !== 'all') return '最近记录中没有匹配的事件'
  if (selected.value) return '此平台还没有记录新事件'
  if (count.value > 0) return '最近记录来自其他平台，请选择具体来源查看'
  if (props.recordedCount > 0) return '已选平台暂无记录，可切换到「所有已记录来源」查看其他事件'
  return '暂无事件，启用监听后新增的任务结果会显示在这里'
})
</script>

<template>
  <section class="message-surface">
    <OverviewSummary :payload="payload" :recorded-count="recordedCount" />
    <div class="overview-tabs" role="group" aria-label="消息视图">
      <button type="button" :aria-pressed="tab === 'sessions'" @click="tab = 'sessions'">
        <el-icon><ChatLineSquare /></el-icon>Codex 会话
      </button>
      <button type="button" :aria-pressed="tab === 'events'" @click="tab = 'events'">
        <el-icon><Bell /></el-icon>实时事件
      </button>
    </div>
    <CodexHistory :active="tab === 'sessions'" :recent="props.events" :channels="payload.channels" />
    <template v-if="tab === 'events'">
      <div class="overview-scope">
        <h2>新增任务与结果</h2>
        <el-radio-group v-model="scope" size="small" aria-label="事件来源范围">
          <el-radio-button value="selected">已选平台 {{ payload.visibleExtensions.length }}</el-radio-button>
          <el-radio-button value="recorded">所有已记录来源 {{ recorded.length }}</el-radio-button>
        </el-radio-group>
      </div>
      <div class="message-toolbar">
        <el-input v-model="query" :prefix-icon="Search" clearable placeholder="搜索任务或错误码" />
        <el-select v-model="status" class="status-select" aria-label="消息状态">
          <el-option v-for="option in statusOptions" :key="option.value" :label="option.label" :value="option.value" />
        </el-select>
      </div>
      <div class="extension-filter" role="group" aria-label="AI 扩展分类">
        <button :class="{ active: !extension }" :aria-pressed="!extension" type="button" @click="extension = ''">
          全部 <span>{{ count }}</span>
        </button>
        <button
          v-for="item in displayed"
          :key="item.key"
          :class="{ active: extension === item.key }"
          :aria-pressed="extension === item.key"
          type="button"
          @click="extension = item.key"
        >
          {{ item.label }} <span>{{ item.event_count }}</span>
        </button>
      </div>
      <p class="event-scope-note">
        标签为累计事件数。列表与搜索限{{ selected ? '该来源' : '全部来源' }}最近 {{ EVENT_LIMIT }} 条，当前匹配 {{ visibleEvents.length }} 条。
        <template v-if="scope === 'recorded'">仅查看已入库记录，保持监听和通知设置不变。</template>
        <template v-else-if="recordedCount > count">另有 {{ recordedCount - count }} 条来自未选来源。</template>
      </p>
      <el-alert v-if="error" :title="error" type="warning" :closable="false" />
      <p v-else-if="loading" class="event-scope-note" role="status">正在加载该来源的记录…</p>
      <MessageFeed
        v-else :events="visibleEvents" :extensions="payload.extensions" :channels="payload.channels"
        :empty-text="emptyText" @select="selectEvent"
      />
    </template>
  </section>
  <TaskDetailDialog
    v-model="selectedEvent"
    :error="detailError"
    :loading="detailLoading"
    :extensions="payload.extensions"
    :channels="payload.channels"
  />
</template>

<style scoped>
.overview-tabs {
  display: flex;
  gap: 24px;
  padding: 0 16px;
  border-bottom: 1px solid var(--line);
}
.overview-tabs button {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 14px 0 12px;
  font-weight: 600;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}
.overview-tabs button:hover { color: var(--ink); }
.overview-tabs button[aria-pressed="true"] { border-color: var(--green); color: var(--green); }

.overview-scope {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  padding: 16px 14px 0;
  gap: 10px;
}
.overview-scope h2 { margin: 0; color: var(--ink); font-size: 15px; }
.event-scope-note { margin: 10px 14px; color: var(--muted); font-size: 12px; }
</style>
