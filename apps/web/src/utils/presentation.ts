import type { ChannelStatus, DeliveryState, EventStatus } from '../types/monitor'

export const statusLabel = (status: EventStatus): string => ({
  running: '进行中', completed: '已完成', failed: '任务失败', interrupted: '已中断', tool_failed: '调用失败', unknown: '未知',
}[status] || status)

export const deliveryLabel = (state?: DeliveryState): string => ({
  pending: '待发送', claimed: '发送中', retrying: '重试中', sent: '已发送', dead: '发送失败', archived: '已停止投递', unconfirmed: '送达未确认', not_configured: '未配置通知',
}[state || 'not_configured'] || state || '未配置通知')

export const statusTone = (status: EventStatus): 'success' | 'danger' | 'warning' | 'info' => {
  if (status === 'completed') return 'success'
  if (status === 'failed' || status === 'tool_failed') return 'danger'
  if (status === 'interrupted') return 'warning'
  return 'info'
}

export const formatTime = (value?: string | null): string => {
  if (!value) return '刚刚'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date)
}

export const platformInitial = (label: string): string => label.trim().slice(0, 1).toUpperCase()

export const channelSummary = (item: ChannelStatus) => {
  if (item.bindingMode !== 'qr' && item.error) return { summary: '本地配置无效', tone: 'error' }
  if (!item.bound && item.error && item.message) return { summary: '绑定状态未知', tone: 'error' }
  if (!item.bound) return { summary: '未绑定', tone: '' }
  if (item.bindingMode === 'none') return { summary: '环境变量配置 · 只读', tone: '' }
  if (item.bindingMode !== 'qr') return { summary: '绑定已保存 · 未验证投递', tone: '' }

  if (item.reconnecting) return {
    summary: item.deliverable ? '绑定已保存 · 正在重连 · 可尝试直发' : '绑定已保存 · 等待连接',
    tone: 'attention',
  }
  const connection = item.gatewayReachable === false ? '网关不可用'
    : item.connected === true ? '已连接' : item.connected === false ? '未连接' : '连接未确认'
  const delivery = item.deliverable === true
    ? item.connected ? '可投递' : '可尝试直发'
    : item.deliverable === false ? '暂不可投递' : '投递能力未确认'
  const tone = item.error || item.deliverable === false || item.gatewayReachable === false ? 'attention'
    : item.connected && item.deliverable ? 'bound' : ''
  return { summary: `绑定已保存 · ${connection} · ${delivery}`, tone }
}
