<script setup lang="ts">
import { ref, toRef, watch } from 'vue'
import { ArrowRight, ChatLineRound, Loading, Monitor, Search } from '@element-plus/icons-vue'
import { useCodexHistory } from '../../composables/useCodexHistory'
import type { ChannelStatus, MonitorEvent } from '../../types/monitor'
import { statusLabel, statusTone } from '../../utils/presentation'
import HistoryPager from './HistoryPager.vue'
import SessionTask from './SessionTask.vue'

const props = defineProps<{ active: boolean; recent: MonitorEvent[]; channels: ChannelStatus[] }>()
const { query, search, threadId, sessions, tasks } = useCodexHistory(toRef(props, 'recent'), toRef(props, 'active'))
const listTop = ref<HTMLElement>()
const taskList = ref<HTMLElement>()
watch(() => sessions.page, () => listTop.value?.scrollIntoView({ block: 'start' }))
watch(() => tasks.page, () => taskList.value?.scrollTo(0, 0))

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})
const timestamp = (value: string) => {
  const date = new Date(value)
  return !value || Number.isNaN(date.getTime()) ? '时间未知' : dateTime.format(date)
}
</script>

<template>
  <section v-show="active" ref="listTop" class="history" aria-label="本地 Codex 会话">
    <div class="history-toolbar">
      <el-input
        v-model="query" :prefix-icon="Search" clearable maxlength="200"
        aria-label="搜索本地会话" placeholder="搜索任务或会话 ID"
      />
      <div v-if="sessions.result" class="page-info">
        <span aria-live="polite">
          {{ search ? '匹配' : '共' }} <strong>{{ sessions.result.total }}</strong> 个会话
        </span>
        <HistoryPager
          v-model="sessions.page" :total="sessions.result.total" :limit="sessions.limit" label="会话分页"
        />
      </div>
    </div>
    <p class="history-note">默认目录包含已归档会话，最近更新优先。查看历史不会发送通知。</p>
    <p v-if="sessions.error" class="read-error" role="alert">
      会话列表加载失败。<el-button link type="primary" @click="sessions.refresh">重试</el-button>
    </p>
    <p v-else-if="!sessions.result || sessions.result.indexing" class="read-status" role="status">
      <el-icon class="is-loading"><Loading /></el-icon>正在读取本地会话…
    </p>
    <p v-if="sessions.result?.diagnostic" class="read-error" role="status">{{ sessions.result.diagnostic }}</p>
    <div v-if="sessions.result?.items.length" class="session-list">
      <button
        v-for="item in sessions.result.items" :key="item.thread_id" type="button"
        class="session-row" aria-haspopup="dialog" @click="threadId = item.thread_id"
      >
        <span class="session-icon">
          <el-icon><Monitor v-if="item.client === 'codex-desktop'" /><ChatLineRound v-else /></el-icon>
        </span>
        <span class="session-main">
          <strong>{{ item.task_summary || (item.task_count ? '未记录提问内容' : '未命名会话') }}</strong>
          <span class="session-meta">
            <span class="session-client">{{ item.client === 'codex-desktop' ? 'Codex Desktop' : 'Codex CLI' }}</span>
            <span>{{ item.task_count }} 个任务</span>
            <span v-if="item.latest_status" :class="statusTone(item.latest_status)">{{ statusLabel(item.latest_status) }}</span>
            <span class="thread-id" :title="item.thread_id">{{ item.thread_id }}</span>
          </span>
        </span>
        <time :datetime="item.updated_at">{{ timestamp(item.updated_at) }}</time>
        <el-icon class="open-icon"><ArrowRight /></el-icon>
      </button>
    </div>
    <el-empty
      v-else-if="sessions.result && !sessions.result.diagnostic && !sessions.result.indexing && !sessions.error"
      :description="search ? '没有匹配的会话，请尝试其他任务关键词或会话 ID' : '暂无本地 Codex 会话'"
      :image-size="72"
    />
    <footer v-if="sessions.result?.has_more || sessions.page > 1" class="page-footer">
      <HistoryPager
        v-if="sessions.result" v-model="sessions.page" :total="sessions.result.total" :limit="sessions.limit" label="会话列表底部分页"
      />
    </footer>
  </section>

  <el-dialog
    :model-value="threadId !== undefined"
    width="min(800px, calc(100vw - 24px))" top="6vh" destroy-on-close
    title="会话详情" @close="threadId = undefined"
  >
    <template #header>
      <div class="session-heading">
        <strong>会话详情</strong>
        <span v-if="tasks.result">{{ tasks.result.total }} 个任务 · 最近优先</span>
        <code>{{ threadId }}</code>
      </div>
    </template>
    <div ref="taskList" class="task-list">
      <p v-if="tasks.error" class="read-error" role="alert">
        未能读取此会话，请检查会话文件是否可用。
        <el-button link type="primary" @click="tasks.refresh">重试</el-button>
      </p>
      <p v-else-if="!tasks.result" class="read-status" role="status">正在加载任务与结果…</p>
      <template v-if="tasks.result">
        <SessionTask
          v-for="(task, index) in tasks.result.items" :key="task.turn_id"
          :task="task" :time="timestamp(task.created_at)" :channels="channels" :expanded="index === 0"
        />
        <el-empty v-if="!tasks.result.total" description="此会话还没有任务" :image-size="64" />
      </template>
    </div>
    <template #footer>
      <div class="task-actions">
        <HistoryPager
          v-if="tasks.result" v-model="tasks.page" :total="tasks.result.total" :limit="tasks.limit" label="会话内任务分页"
        />
        <el-button @click="threadId = undefined">关闭</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.history { scroll-margin-top: 120px; }
.history-toolbar, .page-info, .task-actions, .page-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 16px;
}
.history-toolbar { justify-content: space-between; padding: 16px 16px 0; }
.history-toolbar .el-input { width: min(100%, 380px); }
.history-toolbar :deep(.el-input__wrapper) { min-height: 36px; background: var(--panel-raised); }
.page-info { color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; }
.page-info strong { color: var(--ink); }
.history-note { margin: 9px 16px 14px; color: var(--muted); font-size: 12px; }
.read-status, .read-error {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 12px 16px;
  margin: 0;
  color: var(--muted);
  overflow-wrap: anywhere;
}
.read-error { background: var(--amber-soft); color: var(--amber); }
.session-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 6px 14px;
  width: 100%;
  padding: 14px 16px;
  color: var(--ink);
  background: transparent;
  border: 0;
  border-top: 1px solid var(--line);
  text-align: left;
  cursor: pointer;
}
.session-row:hover { background: var(--panel-raised); }
.session-row:focus-visible { outline: 2px solid var(--green); outline-offset: -2px; }
.session-icon {
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 7px;
  background: var(--green-soft);
  color: var(--green);
  font-size: 17px;
}
.session-main strong, .thread-id { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.session-main strong { font-weight: 600; }
.session-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 12px;
  color: var(--muted);
  font-size: 12px;
  margin-top: 6px;
}
.session-client { color: var(--cyan); }
.thread-id { font-family: ui-monospace, monospace; font-size: 11px; }
.session-row time { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.open-icon { color: var(--muted); }
.session-row:hover .open-icon { color: var(--green); }
.page-footer { justify-content: flex-end; padding: 14px 16px; border-top: 1px solid var(--line); }
.session-heading { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; color: var(--muted); font-size: 12px; }
.session-heading strong { color: var(--ink); font-size: 16px; }
.session-heading code { flex: 1 0 100%; overflow-wrap: anywhere; user-select: all; }
.task-list { display: grid; gap: 10px; overflow-y: auto; padding: 14px 0; max-height: 60vh; }
.task-actions .el-button { margin-left: auto; }

@media (max-width: 800px) {
  .history-toolbar .el-input { width: 100%; }
  .page-info { width: 100%; justify-content: space-between; }
  .session-row { grid-template-columns: minmax(0, 1fr) auto; gap: 6px 10px; padding: 13px; }
  .session-icon { display: none; }
  .session-main strong { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; white-space: normal; overflow-wrap: anywhere; }
  .session-row time { grid-column: 1; }
  .open-icon { grid-area: 1 / 2 / 3 / 3; }
  .session-meta { gap: 4px 10px; }
  .thread-id { flex-basis: 100%; }
}
</style>
