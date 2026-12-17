<script setup lang="ts">
import { ref, shallowRef, watch } from 'vue'
import { monitorApi } from '../../api/monitor'
import type { ChannelStatus, Delivery } from '../../types/monitor'
import { deliveryLabel, statusTone } from '../../utils/presentation'

const props = defineProps<{
  channels: ChannelStatus[]
  deliveries?: Delivery[]
  eventId?: number
}>()
const linked = shallowRef<Delivery[]>()
const error = ref(false)
const channelLabel = (id: string) => props.channels.find(channel => channel.id === id)?.label || id

// The live event dialog already has its delivery rows. A history task only
// needs that separate read when the user asks for notification status.
watch(() => props.eventId, async (id, _, cleanup) => {
  if (id === undefined) return
  linked.value = undefined
  error.value = false
  let current = true
  cleanup(() => { current = false })
  try {
    const event = await monitorApi.event(id)
    if (current) linked.value = event.deliveries || []
  } catch {
    if (current) error.value = true
  }
}, { immediate: true })
</script>

<template>
  <section class="detail-block">
    <div class="detail-label">通知状态</div>
    <p v-if="error" role="alert">暂时无法加载通知状态，请稍后重试。</p>
    <p v-else-if="eventId !== undefined && !linked" role="status">正在加载通知状态…</p>
    <div v-else-if="(linked || deliveries)?.length" class="detail-deliveries">
      <div v-for="delivery in linked || deliveries" :key="delivery.id" class="detail-delivery">
        <span>{{ channelLabel(delivery.channel) }}</span>
        <b :class="statusTone(delivery.state === 'sent' ? 'completed' : delivery.state === 'dead' ? 'failed' : 'interrupted')">{{ deliveryLabel(delivery.state) }}</b>
        <small v-if="delivery.last_error">{{ delivery.last_error }}</small>
      </div>
    </div>
    <p v-else>无投递记录</p>
  </section>
</template>
