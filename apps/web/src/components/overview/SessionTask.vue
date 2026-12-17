<script setup lang="ts">
import { ref } from 'vue'
import { ArrowRight } from '@element-plus/icons-vue'
import type { CodexTask } from '../../types/codex-history'
import type { ChannelStatus } from '../../types/monitor'
import { statusLabel, statusTone } from '../../utils/presentation'
import EventDeliveries from './EventDeliveries.vue'

defineProps<{ task: CodexTask; time: string; channels: ChannelStatus[]; expanded: boolean }>()
const showDeliveries = ref(false)
</script>

<template>
  <details class="task" :open="expanded">
    <summary>
      <span class="task-meta">
        <strong :class="statusTone(task.status)">{{ statusLabel(task.status) }}</strong>
        <time :datetime="task.created_at">{{ time }}</time>
        <el-icon><ArrowRight /></el-icon>
      </span>
      <span class="question">{{ task.task_summary || '未记录提问内容' }}</span>
    </summary>
    <div class="task-body">
      <template v-if="task.status === 'completed'">
        <strong>任务结果</strong>
        <p>{{ task.answer_text || '未采集到最终回答' }}</p>
      </template>
      <p v-else-if="task.status === 'running'">尚未记录最终结果</p>
      <template v-else>
        <strong>{{ task.status === 'failed' ? '失败原因' : '中断原因' }}</strong>
        <p>{{ task.failure_message || task.error_code || '未记录原因' }}</p>
      </template>
      <template v-if="task.event_id !== null">
        <button type="button" :aria-expanded="showDeliveries" @click="showDeliveries = !showDeliveries">
          {{ showDeliveries ? '收起通知状态' : '查看通知状态' }}
        </button>
        <EventDeliveries v-if="showDeliveries" :event-id="task.event_id" :channels="channels" />
      </template>
    </div>
  </details>
</template>

<style scoped>
.task { min-width: 0; border: 1px solid var(--line); border-radius: 7px; }
summary { padding: 12px 14px; cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary:hover { background: var(--panel-raised); }
.task-meta { display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: 12px; }
.task-meta .el-icon { margin-left: auto; }
.task[open] .el-icon { transform: rotate(90deg); }
.question { display: block; margin-top: 5px; font-weight: 600; color: var(--ink); white-space: pre-wrap; overflow-wrap: anywhere; }
.task:not([open]) .question { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-body { padding: 14px; border-top: 1px solid var(--line); color: var(--ink); }
.task-body strong { display: block; margin-bottom: 6px; color: var(--muted); font-size: 12px; }
.task-body p { margin: 0; line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; }
.task-body button { display: block; margin-top: 10px; padding: 3px 0; border: 0; background: transparent; color: var(--cyan); cursor: pointer; }
.task-body .detail-block { margin-top: 8px; }
</style>
