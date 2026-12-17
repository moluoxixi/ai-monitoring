<script setup lang="ts">
import { computed } from 'vue'
import type { ExtensionPayload } from '../../types/monitor'
import { detectionLabel, sessionFileLabel, sessionStartLabel } from '../../utils/extension-selection'

const props = defineProps<{ payload: ExtensionPayload; recordedCount: number }>()
const enabled = computed(() => props.payload.sessionSources.filter(source => source.enabled))
const sourceLabel = (id: string) => id === 'codex' ? 'Codex'
  : props.payload.extensions.find(item => item.key === id)?.label || id
</script>

<template>
  <div class="overview-summary">
    <span>{{ detectionLabel(payload) }}</span>
    <span>{{ sessionFileLabel(payload.sessionSources) }}</span>
    <span>累计记录 {{ recordedCount }} 条事件</span>
    <details>
      <summary>监听与统计说明</summary>
      <ul v-if="enabled.length">
        <li v-for="source in enabled" :key="source.id">
          {{ sourceLabel(source.id) }} {{ sessionStartLabel(source) }} ·
          {{ source.files === undefined ? '文件数待确认' : source.files + ' 个会话文件' }}
        </li>
      </ul>
      <p>新安装默认只监听 Codex。只有运行期间监听到的新增结果才会按设置通知，重启不会补发旧消息。</p>
      <p>会话文件按已启用的来源统计，Codex CLI 和 Desktop 共用同一来源。会话按 ID 合并，同一会话可以没有事件，也可以产生多条事件。</p>
      <p>累计数包含所有来源去重入库的任务结果、工具错误、诊断和测试事件。打开会话或事件详情后才加载回答正文。</p>
    </details>
  </div>
</template>

<style scoped>
.overview-summary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 20px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line);
  font-size: 13px;
  color: var(--muted);
}
details { font-size: 12px; overflow-wrap: anywhere; }
details[open] { flex-basis: 100%; }
summary { width: fit-content; color: var(--cyan); cursor: pointer; }
p, ul { margin: 8px 0 0; }
ul { padding-left: 20px; }
</style>
