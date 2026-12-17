<script setup lang="ts">
import { computed } from 'vue'
import { Bell, Check, CircleCheck } from '@element-plus/icons-vue'
import type { ChannelStatus, ExtensionCard, SessionSourceSummary } from '../../types/monitor'
import { sessionStartLabel } from '../../utils/extension-selection'

const props = defineProps<{
  extension: ExtensionCard
  channels: ChannelStatus[]
  saving: boolean
  scanScope: string
  scanStatus: string
  scanPending: boolean
  visible: boolean
  sessionSource?: SessionSourceSummary
}>()
const emit = defineEmits<{
  test: []
}>()

const boundCount = computed(() => props.channels.filter(item => item.bound).length)
const capabilities = computed(() => [
  ['任务完成', props.extension.adapter.capabilities.completed],
  ['任务失败', props.extension.adapter.capabilities.failed],
  ['任务中断', props.extension.adapter.capabilities.interrupted],
  ['工具错误', props.extension.adapter.capabilities.toolFailed],
  ['Trace', props.extension.adapter.capabilities.tracing],
].filter((item): item is [string, true] => item[1] === true))
const runtimeState = computed(() => {
  const item = props.extension
  if (item.runtime === 'custom') return props.sessionSource ? (item.adapter.active ? '已启用' : '已停用') : '历史来源'
  if (props.scanScope !== 'host') return '无法扫描宿主机'
  if (props.scanPending) return '正在检测客户端'
  if (props.scanStatus === 'unavailable') return '客户端扫描不可用'
  if (item.detected) return item.running ? '已检测到客户端，正在运行' : '已检测到客户端'
  return '未检测到客户端'
})
const runtimeStateClass = computed(() => {
  if (props.extension.runtime === 'custom' && !props.extension.adapter.active) return 'unavailable'
  if (props.extension.monitorVerified) return 'verified'
  if (props.extension.monitorConfigured) return 'configured'
  if (props.extension.detected) return 'detected'
  return 'unavailable'
})
const runtimeLabel = computed(() => ({ cli: 'CLI', desktop: 'Desktop', quest: 'Quest', custom: '自定义' })[props.extension.runtime])
</script>

<template>
  <section class="extension-panel">
    <header class="extension-header">
      <div class="extension-identity">
        <span class="extension-glyph">{{ extension.label.slice(0, 1) }}</span>
        <div>
          <div class="extension-title-line">
            <h2>{{ extension.product }}</h2>
            <el-tag size="small" effect="plain">{{ runtimeLabel }}</el-tag>
          </div>
          <span class="extension-state" :class="runtimeStateClass">
            <i />{{ runtimeState }}
            <template v-if="extension.monitorConfigured"> · 已配置监控</template>
            <template v-if="extension.monitorVerified"> · 已验证真实事件</template>
            <template v-else-if="extension.monitorConfigured"> · 等待真实事件</template>
            · {{ extension.event_count }} 条已记录事件
          </span>
          <p v-if="sessionSource" class="source-note">{{ sessionStartLabel(sessionSource) }}</p>
          <p v-if="!visible" class="source-note">未选中此平台，新事件不会发出通知。</p>
        </div>
      </div>
      <div v-if="extension.runtime !== 'custom'" class="extension-actions">
        <el-button
          type="primary"
          :icon="Bell"
          :disabled="!boundCount || !visible"
          :loading="saving"
          @click="emit('test')"
        >
          测试通知
        </el-button>
      </div>
    </header>

    <div class="extension-section capability-section">
      <div class="section-heading">
        <span class="section-icon"><el-icon><CircleCheck /></el-icon></span>
        <strong>事件能力</strong>
      </div>
      <div v-if="capabilities.length" class="capability-list">
        <span v-for="item in capabilities" :key="item[0]"><el-icon><Check /></el-icon>{{ item[0] }}</span>
      </div>
      <p v-else class="section-empty">当前仅保留平台目录，完成事件适配后可启用监控。</p>
    </div>
  </section>
</template>
