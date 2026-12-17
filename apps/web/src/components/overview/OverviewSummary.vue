<script setup lang="ts">
import { computed } from 'vue'
import type { ExtensionPayload } from '../../types/monitor'
import { detectionLabel, sessionFileLabel, sessionStartLabel } from '../../utils/extension-selection'

const props = defineProps<{ payload: ExtensionPayload; recordedCount: number }>()
const enabled = computed(() => props.payload.sessionSources.filter(source => source.enabled))
const sourceLabel = (id: string) => id === 'codex' ? 'Codex'
  : props.payload.extensions.find(item => item.key === id)?.label || id
const start = computed(() => {
  const [first] = enabled.value
  if (!first) return '监听与统计说明'
  if (enabled.value.length > 1) return enabled.value.length + ' 个已启用来源的监听起点与统计说明'
  return sourceLabel(first.id) + ' ' + sessionStartLabel(first) + ' · 统计说明'
})
</script>

<template>
  <div class="overview-summary">
    <div class="overview-totals">
      <span>{{ detectionLabel(payload) }}</span>
      <span>{{ sessionFileLabel(payload.sessionSources) }}</span>
      <span>累计记录 {{ recordedCount }} 条事件</span>
    </div>
    <details>
      <summary>{{ start }}</summary>
      <ul v-if="enabled.length > 1">
        <li v-for="source in enabled" :key="source.id">
          {{ sourceLabel(source.id) }} · {{ sessionStartLabel(source) }} ·
          {{ source.files === undefined ? '文件数待确认' : source.files + ' 个会话文件' }}
        </li>
      </ul>
      <p>新安装默认只监听 Codex。文件监听从安装或启用时起增量读取，重启后沿用进度。扫描客户端不会开启监听或导入历史对话。</p>
      <p>会话文件按已启用的来源统计，Codex CLI 和 Desktop 共用同一来源。一份文件可以没有新任务，也可以产生多条事件。</p>
      <p>累计数包含所有来源去重入库的任务结果、工具错误、诊断和测试事件。只有点击任务详情时才会加载回答正文。</p>
    </details>
  </div>
</template>

<style scoped>
.overview-summary { padding: 14px 16px; border-bottom: 1px solid var(--line); }
.overview-totals { display: flex; flex-wrap: wrap; gap: 6px 20px; font-size: 13px; color: var(--muted); }
.overview-totals span:last-child { color: var(--ink); font-weight: 600; }
details { margin-top: 6px; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
summary { width: fit-content; color: var(--cyan); cursor: pointer; }
p, ul { margin: 8px 0 0; }
ul { padding-left: 20px; }
</style>
