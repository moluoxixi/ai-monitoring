<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { monitorApi } from './api/monitor'
import AppHeader from './components/layout/AppHeader.vue'
import ChannelBindingDialog from './components/channels/ChannelBindingDialog.vue'
import CredentialBindingDialog from './components/channels/CredentialBindingDialog.vue'
import { useMonitor } from './composables/useMonitor'
import { useTheme } from './composables/useTheme'
import type { BindingStartResult, ChannelStatus } from './types/monitor'
import ExtensionsView from './views/ExtensionsView.vue'
import OverviewView from './views/OverviewView.vue'

const {
  events, extensions, channels, extensionPayload, notificationSettings, loading, refreshing, error, refresh, desktop,
  checkingChannels, channelError, refreshChannels,
} = useMonitor()
const { theme, toggleTheme } = useTheme()
const activeView = ref('overview')
const recordedEventCount = computed(() =>
  extensions.value.reduce((count, item) => count + item.event_count, extensionPayload.value.otherEventCount),
)
const selectedExtension = ref('codex-cli')
const saving = ref(false)
const qrChannel = shallowRef<ChannelStatus>()
const credential = shallowRef<{ channel: ChannelStatus; start: Extract<BindingStartResult, { mode: 'credential' }> }>()

const run = async (action: () => Promise<unknown>, success: string) => {
  saving.value = true
  try {
    await action()
    ElMessage.success(success)
    await refresh(true)
  } catch (reason) {
    ElMessage.error(reason instanceof Error ? reason.message : '操作失败')
  } finally {
    saving.value = false
  }
}

const testNotification = async (key: string) => {
  if (saving.value) return
  try {
    await ElMessageBox.confirm('将向所有已绑定通道发送真实测试通知。网关不可用时，消息可能延迟或投递失败。', '发送测试通知？', {
      confirmButtonText: '发送测试通知', cancelButtonText: '取消', type: 'warning',
    })
  } catch { return }
  saving.value = true
  try {
    const result = await monitorApi.testNotification(key)
    if (!result.channels.length) ElMessage.warning('测试事件已记录，没有通道进入发送队列')
    else ElMessage.success('测试消息已进入发送队列，投递结果请查看消息详情')
    await refresh(true)
  } catch (reason) {
    ElMessage.error(reason instanceof Error ? reason.message : '测试失败')
  } finally {
    saving.value = false
  }
}

const bindChannel = async (id: string) => {
  const channel = channels.value.find(item => item.id === id)
  if (!channel || channel.bindingMode === 'none' || saving.value || qrChannel.value || credential.value) return
  if (channel.bound) {
    const impact = channel.bindingMode === 'qr'
      ? '扫码可能更改 OpenClaw 登录状态。保存新绑定后，所有扩展将改用新账号接收通知。'
      : '保存后将替换此通道的本地配置，对所有扩展生效。'
    try {
      await ElMessageBox.confirm(impact, `重新绑定${channel.label}？`, {
        confirmButtonText: channel.bindingMode === 'qr' ? '重新扫码' : '重新配置', cancelButtonText: '取消', type: 'warning',
      })
    } catch { return }
  }
  if (channel.bindingMode === 'qr') {
    qrChannel.value = channel
    return
  }
  saving.value = true
  try {
    const start = await monitorApi.startBinding(channel.id)
    if (start.mode === 'credential' && start.form?.fields.length) credential.value = { channel, start }
    else ElMessage.warning('通道配置表单不可用，请刷新后重试')
  } catch (reason) {
    ElMessage.error(reason instanceof Error ? reason.message : '无法启动绑定')
  } finally {
    saving.value = false
  }
}

const credentialCompleted = () => {
  ElMessage.success(`${credential.value?.channel.label}绑定已保存，实际投递尚未验证`)
  void refreshChannels()
}

const unbindChannel = async (id: string) => {
  const channel = channels.value.find(item => item.id === id)
  if (!channel?.bound || channel.bindingMode === 'none' || saving.value) return
  const impact = channel.bindingMode === 'qr'
    ? '仅移除本地通知映射，保留 OpenClaw 的登录状态和配置。'
    : '仅移除此通道的本地配置，不会注销第三方账号。'
  try {
    await ElMessageBox.confirm(`${impact}所有扩展将停止通过此通道发送新通知，其他通道不受影响。`, `解绑${channel.label}？`, {
      confirmButtonText: '确认解绑', cancelButtonText: '取消', type: 'warning',
    })
  } catch { return }
  saving.value = true
  try {
    const { removed } = await monitorApi.unbind(id)
    if (removed) ElMessage.success(`${channel.label}的本地绑定已移除`)
    else ElMessage.info(`${channel.label}已无本地绑定`)
  } catch (reason) {
    ElMessage.error(reason instanceof Error ? reason.message : '解绑失败')
  } finally {
    saving.value = false
    void refreshChannels()
  }
}

const scanExtensions = async () => {
  saving.value = true
  try {
    const { scanStatus } = await monitorApi.scanExtensions()
    if (scanStatus === 'unavailable') ElMessage.warning('无法扫描宿主机，仍可查看平台目录和历史记录')
    else if (scanStatus === 'degraded') ElMessage.warning('部分客户端检测不可用')
    else ElMessage.success('平台扫描完成')
    await refresh(true)
  } catch (reason) {
    ElMessage.error(reason instanceof Error ? reason.message : '扫描失败')
  } finally {
    saving.value = false
  }
}
const saveExtensionPreferences = (keys: string[]) => run(() => monitorApi.saveExtensionPreferences(keys), '显示平台已保存')
const saveNotificationSettings = (settings: { taskLimit: number; resultLimit: number }) => run(
  () => monitorApi.saveNotificationSettings(settings), '通知长度已保存',
)
const setAutostart = async (enabled: boolean) => {
  try {
    await desktop.setAutostart(enabled)
    ElMessage.success(enabled ? '已启用开机自启' : '已关闭开机自启')
  } catch (reason) {
    ElMessage.error(reason instanceof Error ? reason.message : '开机自启设置失败')
  }
}
</script>

<template>
  <div class="app-shell">
    <AppHeader
      :active-view="activeView"
      :event-count="recordedEventCount"
      :refreshing="refreshing"
      :theme="theme"
      :device="extensionPayload.device"
      @refresh="refresh()"
      @toggle-theme="toggleTheme"
      @view="activeView = $event"
    />
    <main class="page-shell">
      <el-alert v-if="error" class="page-error" :title="error" type="error" show-icon :closable="false"><el-button link type="danger" @click="refresh()">重试</el-button></el-alert>

      <div v-loading="loading" class="view-container">
        <OverviewView
          v-if="activeView === 'overview'"
          :events="events"
          :payload="extensionPayload"
          :recorded-count="recordedEventCount"
        />
        <ExtensionsView
          v-else
          :extensions="extensions"
          :channels="channels"
          :checking-channels="checkingChannels"
          :channel-error="channelError"
          :selected-key="selectedExtension"
          :session-sources="extensionPayload.sessionSources"
          :saving="saving"
          :scan-scope="extensionPayload.scanScope"
          :scan-status="extensionPayload.scanStatus"
          :scanned-at="extensionPayload.scannedAt"
          :device="extensionPayload.device"
          :configurable-extensions="extensionPayload.configurableExtensions"
          :visible-extensions="extensionPayload.visibleExtensions"
          :notification-settings="notificationSettings"
          :desktop="desktop"
          @select="selectedExtension = $event"
          @test="testNotification"
          @refresh-channels="refreshChannels"
          @bind="bindChannel"
          @unbind="unbindChannel"
          @scan="scanExtensions"
          @sources-changed="refresh(true)"
          @save-preferences="saveExtensionPreferences"
          @save-notification-settings="saveNotificationSettings"
          @set-autostart="setAutostart"
        />
      </div>
    </main>
    <ChannelBindingDialog
      v-if="qrChannel"
      :channel="qrChannel"
      @changed="refreshChannels"
      @close="qrChannel = undefined"
    />
    <CredentialBindingDialog
      v-if="credential"
      :channel="credential.channel.id"
      :label="credential.channel.label"
      :message="credential.start.message"
      :help-url="credential.start.helpUrl"
      :form="credential.start.form"
      @bound="credentialCompleted"
      @close="credential = undefined"
      @failed="ElMessage.error($event)"
    />
  </div>
</template>
