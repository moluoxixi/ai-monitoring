<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { FolderOpened, Refresh, Setting } from '@element-plus/icons-vue'
import type { DesktopIntegrations } from '../composables/useDesktopIntegrations'
import type { ChannelStatus, DeviceInfo, ExtensionCard, NotificationSettings, SessionSourceSummary } from '../types/monitor'
import ChannelBindings from '../components/channels/ChannelBindings.vue'
import ExtensionPanel from '../components/extensions/ExtensionPanel.vue'
import { detectionLabel, filterExtensionsByKeys, reconcileVisibleKeys } from '../utils/extension-selection'

const props = defineProps<{
  extensions: ExtensionCard[]
  sessionSources: SessionSourceSummary[]
  channels: ChannelStatus[]
  checkingChannels: boolean
  channelError: string
  selectedKey: string
  saving: boolean
  scanScope: string
  scanStatus: string
  scannedAt: string | null
  device: DeviceInfo
  configurableExtensions: string[]
  visibleExtensions: string[]
  notificationSettings: NotificationSettings
  desktop: DesktopIntegrations
}>()
const emit = defineEmits<{
  select: [key: string]
  test: [key: string]
  refreshChannels: []
  bind: [channel: string]
  unbind: [channel: string]
  scan: []
  sourcesChanged: []
  savePreferences: [keys: string[]]
  saveNotificationSettings: [settings: NotificationSettings]
  setAutostart: [enabled: boolean]
}>()

const SessionSourcesView = defineAsyncComponent(() => import('./SessionSourcesView.vue'))
const sourceEditorOpen = ref(false)
const mode = ref<'selected' | 'all'>('selected')
const active = ref(props.selectedKey || '')
// Preserve only user edits while a background scan changes the available keys.
const preferenceEdits = ref(new Map<string, boolean>())
const preferenceDraft = computed({
  get: () => props.configurableExtensions.filter(key => preferenceEdits.value.get(key) ?? props.visibleExtensions.includes(key)),
  set: (keys: string[]) => {
    const chosen = new Set(keys)
    for (const key of props.configurableExtensions) {
      if (chosen.has(key) === props.visibleExtensions.includes(key)) preferenceEdits.value.delete(key)
      else preferenceEdits.value.set(key, chosen.has(key))
    }
  },
})
const taskLimitDraft = ref(100)
const resultLimitDraft = ref(2000)
const settingsOpen = ref(false)

const selectedExtensions = computed(() => filterExtensionsByKeys(props.extensions, props.visibleExtensions))
const displayedExtensions = computed(() => mode.value === 'selected' ? selectedExtensions.value : props.extensions)
const configurableExtensions = computed(() => filterExtensionsByKeys(props.extensions, props.configurableExtensions))
const selected = computed(() => displayedExtensions.value.find(item => item.key === active.value) || displayedExtensions.value[0])
const scanPending = computed(() => props.scanScope === 'host' && !props.scannedAt)
const scanSummary = computed(() => {
  const label = detectionLabel(props)
  if (props.scanScope !== 'host') return label + '，可查看支持目录'
  if (!props.scannedAt) return label
  return label + ' · ' + new Date(props.scannedAt).toLocaleString('zh-CN', { hour12: false })
})
const selectedSource = computed(() => props.sessionSources.find(source =>
  source.id === selected.value?.key || (source.id === 'codex' && selected.value?.key.startsWith('codex-')),
))

watch(() => props.selectedKey, value => { if (value) active.value = value })
watch(active, value => emit('select', value))
watch(displayedExtensions, extensions => {
  if (!extensions.some(extension => extension.key === active.value)) {
    active.value = extensions[0]?.key || ''
  }
}, { immediate: true })
watch(settingsOpen, () => preferenceEdits.value.clear())
watch(() => props.notificationSettings, value => {
  if (settingsOpen.value) return
  taskLimitDraft.value = value.taskLimit
  resultLimitDraft.value = value.resultLimit
}, { immediate: true, deep: true })

const savePreferences = () => emit('savePreferences', reconcileVisibleKeys(preferenceDraft.value, props.configurableExtensions))
const saveLimits = () => emit('saveNotificationSettings', {
  taskLimit: taskLimitDraft.value,
  resultLimit: resultLimitDraft.value,
})
</script>

<template>
  <SessionSourcesView
    v-if="sourceEditorOpen"
    :visible-extensions="visibleExtensions"
    @close="sourceEditorOpen = false"
    @changed="emit('sourcesChanged')"
  />
  <section v-else class="extension-workspace">
    <div class="extension-toolbar">
      <el-radio-group v-model="mode" size="small" aria-label="平台显示范围">
        <el-radio-button value="selected">已选平台 {{ selectedExtensions.length }}</el-radio-button>
        <el-radio-button value="all">全部平台 {{ extensions.length }}</el-radio-button>
      </el-radio-group>
      <span class="scan-meta" role="status"><span class="device-pill">{{ device.label }}<i v-if="device.container"> · 容器</i></span> {{ scanSummary }}</span>
      <div class="extension-toolbar-actions">
        <el-button :icon="FolderOpened" @click="sourceEditorOpen = true">会话来源</el-button>
        <el-tooltip content="重新扫描" placement="bottom">
          <el-button :icon="Refresh" circle :loading="saving" aria-label="重新扫描" @click="emit('scan')" />
        </el-tooltip>
        <el-popover
          v-model:visible="settingsOpen"
          placement="bottom-end"
          :width="360"
          trigger="click"
          popper-class="extension-settings-popover"
        >
          <template #reference>
            <el-button :icon="Setting" circle aria-label="扩展设置" />
          </template>
          <div class="extension-settings">
            <div class="setting-block">
              <strong>显示平台</strong>
              <small>勾选项会显示在首页，并允许后续通知。取消勾选会停止该平台的新通知，保留监听和历史事件。</small>
              <el-checkbox-group v-model="preferenceDraft" class="platform-options" :disabled="scanPending">
                <el-checkbox v-for="extension in configurableExtensions" :key="extension.key" :value="extension.key">
                  {{ extension.label }}
                </el-checkbox>
              </el-checkbox-group>
              <small v-if="scanPending">检测结束后可选择平台。</small>
              <el-empty v-else-if="!configurableExtensions.length" :image-size="54" description="未检测到可配置平台" />
              <el-button type="primary" size="small" :loading="saving" :disabled="scanPending || !configurableExtensions.length" @click="savePreferences">保存平台</el-button>
            </div>
            <div class="setting-block">
              <strong>通知长度</strong>
              <label class="limit-field">
                <span>提问</span>
                <el-input-number v-model="taskLimitDraft" :min="1" :max="2000" :step="50" controls-position="right" />
              </label>
              <label class="limit-field">
                <span>结果 / 失败消息</span>
                <el-input-number v-model="resultLimitDraft" :min="1" :max="24000" :step="500" controls-position="right" />
              </label>
              <el-button type="primary" size="small" :loading="saving" @click="saveLimits">保存长度</el-button>
            </div>
            <div v-if="desktop.available" class="setting-block">
              <strong>桌面行为</strong>
              <label class="limit-field">
                <span>开机自启</span>
                <el-switch
                  :model-value="desktop.autostartEnabled"
                  :loading="desktop.autostartLoading"
                  @change="emit('setAutostart', Boolean($event))"
                />
              </label>
              <small>关闭主窗口后，AI Monitor 会继续在系统托盘运行。</small>
            </div>
          </div>
        </el-popover>
      </div>
    </div>

    <div v-if="displayedExtensions.length" class="extension-switcher">
      <el-tabs v-model="active" class="extension-tabs">
        <el-tab-pane v-for="extension in displayedExtensions" :key="extension.key" :name="extension.key">
          <template #label>
            <span class="extension-tab-label">
              <i :class="{
                verified: extension.monitorVerified,
                configured: !extension.monitorVerified && extension.monitorConfigured,
                detected: !extension.monitorConfigured && extension.detected,
              }" />
              {{ extension.label }}
              <small :title="extension.event_count + ' 条已记录事件'">{{ extension.event_count }}</small>
            </span>
          </template>
        </el-tab-pane>
      </el-tabs>
    </div>
    <el-empty
      v-else
      class="extension-empty"
      description="暂无已选平台，可在扩展设置中选择显示平台"
    >
      <el-button @click="mode = 'all'">查看全部平台</el-button>
    </el-empty>
    <ExtensionPanel
      v-if="selected"
      :extension="selected"
      :visible="visibleExtensions.includes(selected.key)"
      :scan-pending="scanPending"
      :scan-status="scanStatus"
      :session-source="selectedSource"
      :channels="channels"
      :saving="saving"
      :scan-scope="scanScope"
      @test="emit('test', selected.key)"
    />
    <ChannelBindings
      :channels="channels"
      :checking="checkingChannels"
      :error="channelError"
      :saving="saving"
      @refresh="emit('refreshChannels')"
      @bind="emit('bind', $event)"
      @unbind="emit('unbind', $event)"
    />
  </section>
</template>
