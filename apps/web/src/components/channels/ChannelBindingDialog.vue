<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { CircleCheck, Loading, Refresh } from '@element-plus/icons-vue'
import { useQrBinding } from '../../composables/useQrBinding'
import type { ChannelStatus } from '../../types/monitor'

const props = defineProps<{ channel: ChannelStatus }>()
const emit = defineEmits<{ close: []; changed: [] }>()
const { state, message, qrImage, start, cancel } = useQrBinding(
  props.channel.id,
  () => emit('changed'),
  () => ElMessage.warning(`无法确认${props.channel.label}扫码已取消，请刷新通道状态`),
)
const titles = {
  preparing: '准备扫码', pending: '等待扫码', awaiting_context: '已扫码，等待微信首条消息',
  bound: '绑定已保存', failed: '绑定失败', expired: '扫码会话已过期', cancelled: '扫码已取消',
}

const close = () => {
  cancel()
  emit('close')
}
void start()
</script>

<template>
  <el-dialog
    :model-value="true"
    :title="(channel.bound ? '重新绑定' : '绑定') + channel.label"
    width="min(430px, calc(100vw - 28px))"
    :before-close="close"
  >
    <div class="qr-binding" role="status">
      <div v-if="state === 'preparing' || state === 'pending'" class="qr-frame">
        <img v-if="qrImage" :src="qrImage" :alt="`${channel.label}绑定二维码`" />
        <el-icon v-else class="is-loading"><Loading /></el-icon>
      </div>
      <div v-if="state === 'bound'" class="binding-result success">
        <el-icon><CircleCheck /></el-icon><strong>{{ titles[state] }}</strong>
        <p>所有扩展共享此绑定。请在通道列表查看连接和投递状态。</p>
      </div>
      <template v-else>
        <strong :class="{ danger: state === 'failed' || state === 'expired' }">{{ titles[state] }}</strong>
        <p v-if="state === 'awaiting_context'">请用刚才扫码的微信给机器人发一条消息，并保持此窗口打开。收到会话信息后将自动保存绑定。</p>
        <p v-else-if="message && message !== titles[state]">{{ message }}</p>
        <small v-if="state === 'awaiting_context'">扫码会话自获取二维码起约 5 分钟内有效。</small>
        <small v-if="state === 'pending'">扫码可能更改 OpenClaw 登录状态。绑定成功后对所有扩展生效。</small>
      </template>
    </div>
    <template #footer>
      <el-button v-if="state !== 'bound' && state !== 'awaiting_context'" :icon="Refresh" :loading="state === 'preparing'" @click="start">
        刷新二维码
      </el-button>
      <el-button @click="close">{{ state === 'bound' ? '完成' : ['failed', 'expired', 'cancelled'].includes(state) ? '关闭' : '取消' }}</el-button>
    </template>
  </el-dialog>
</template>
