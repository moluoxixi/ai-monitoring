<script setup lang="ts">
import { computed } from 'vue'
import { Message, Refresh } from '@element-plus/icons-vue'
import type { ChannelStatus } from '../../types/monitor'
import { notificationChannels } from '../../utils/notification-channels'
import { channelSummary, platformInitial } from '../../utils/presentation'

const props = defineProps<{ channels: ChannelStatus[]; checking: boolean; error: string; saving: boolean }>()
const emit = defineEmits<{ refresh: []; bind: [channel: string]; unbind: [channel: string] }>()
const rows = computed(() => notificationChannels(props.channels)
  .map(channel => ({ channel, ...channelSummary(channel) })))
const boundCount = computed(() => rows.value.filter(row => row.channel.bound).length)
</script>

<template>
  <section class="extension-section channel-section" :aria-busy="checking" aria-label="全局通知通道">
    <div class="section-heading">
      <span class="section-icon"><el-icon><Message /></el-icon></span>
      <strong>全局通知通道</strong>
      <small>已绑定 {{ boundCount }} / {{ rows.length }}</small>
      <el-button :icon="Refresh" size="small" :loading="checking" :disabled="saving" @click="emit('refresh')">
        刷新状态
      </el-button>
    </div>
    <p class="channel-scope">所有扩展共享这些绑定，换号和解绑会全局生效。实际投递结果请查看消息详情。</p>
    <p v-if="error" role="alert" class="channel-scope warning">{{ error }}</p>
    <div class="channel-bindings">
      <article v-for="{ channel, summary, tone } in rows" :key="channel.id" class="binding-row" :class="[tone, { 'has-route': channel.bound }]">
        <span class="channel-mark" aria-hidden="true">{{ platformInitial(channel.label) }}</span>
        <div class="channel-copy">
          <strong>{{ channel.label }}</strong>
          <small>{{ summary }}</small>
        </div>
        <div v-if="channel.bindingMode !== 'none'" class="binding-actions">
          <el-button
            v-if="channel.bound"
            size="small"
            text
            :disabled="saving || checking"
            :aria-label="'解绑' + channel.label"
            @click="emit('unbind', channel.id)"
          >解绑</el-button>
          <el-button
            size="small"
            :type="channel.bound ? 'default' : 'primary'"
            :disabled="saving || checking"
            :aria-label="(channel.bound ? '重新绑定' : '绑定') + channel.label"
            @click="emit('bind', channel.id)"
          >{{ !channel.bound ? '绑定' : channel.bindingMode === 'qr' ? '重绑 / 换号' : '重新配置' }}</el-button>
        </div>
        <p v-if="channel.reconnecting" class="channel-detail">
          {{ channel.id === 'openclaw-qq' ? '网关或 QQ 正在连接，连接后会发送本次运行中待发的通知。' : '微信连接正在恢复，稍后自动刷新。' }}
        </p>
        <p v-else-if="channel.message" class="channel-detail">{{ channel.message }}</p>
      </article>
    </div>
  </section>
</template>
