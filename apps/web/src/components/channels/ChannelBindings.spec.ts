import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it, vi } from 'vitest'
import type { ChannelStatus } from '../../types/monitor'
import { channelSummary } from '../../utils/presentation'
import ChannelBindings from './ChannelBindings.vue'

vi.mock('element-plus/es/components/base/style/css', () => ({}))
vi.mock('element-plus/es/components/button/style/css', () => ({}))
vi.mock('element-plus/es/components/icon/style/css', () => ({}))

const qq: ChannelStatus = {
  id: 'openclaw-qq', label: 'QQ 机器人', bindingMode: 'qr', bound: true, error: true,
  gatewayReachable: false, connected: false, deliverable: false, message: '请检查网关和鉴权配置',
}
const weixin: ChannelStatus = {
  id: 'openclaw-weixin', label: '微信机器人', bindingMode: 'qr', bound: false, error: false,
  connected: false, deliverable: false,
}

describe('global notification channels', () => {
  it('filters obsolete and duplicate ids from both the form list and the binding count', async () => {
    const channels: ChannelStatus[] = [
      { ...qq, reconnecting: true }, weixin, weixin, { ...qq, id: 'pushplus', label: 'Legacy' },
      { id: 'apprise-webhook', label: '通用 Webhook', bindingMode: 'credential', error: false, bound: true },
      { id: 'apprise-wecom', label: '企业微信机器人', bindingMode: 'credential', error: false, bound: false },
    ]
    const html = await renderToString(createSSRApp({
      render: () => h(ChannelBindings, { channels, checking: false, error: '', saving: false }),
    }))
    expect(html).toContain('已绑定 2 / 4')
    expect(html).toContain('绑定已保存 · 等待连接')
    expect(html).toContain('通用 Webhook')
    expect(html).toContain('企业微信机器人')
    expect(html).not.toMatch(/Legacy|请检查网关和鉴权配置/)
  })

  it('renders local routes, unavailable gateways and unbound accounts separately', async () => {
    const html = await renderToString(createSSRApp({
      render: () => h(ChannelBindings, { channels: [qq, weixin], checking: false, error: '', saving: false }),
    }))
    expect(html).toContain('所有扩展共享')
    expect(html).toContain('已绑定 1 / 2')
    expect(html).toContain('绑定已保存 · 网关不可用 · 暂不可投递')
    expect(html).toContain('请检查网关和鉴权配置')
    expect(html).toContain('未绑定')
    expect(html).toContain('解绑QQ 机器人')
    expect(html).toContain('重绑 / 换号')
    expect(html).not.toContain('解绑微信机器人')
    expect(html).not.toContain('连接异常')
  })

  it('keeps locally bound accounts actionable before the gateway confirms their connection', async () => {
    const local: ChannelStatus = { id: 'openclaw-qq', label: 'QQ 机器人', bindingMode: 'qr', bound: true, error: false }
    const html = await renderToString(createSSRApp({
      render: () => h(ChannelBindings, { channels: [local], checking: false, error: '', saving: false }),
    }))
    expect(html).toContain('绑定已保存 · 连接未确认 · 投递能力未确认')
    expect(html).toContain('解绑QQ 机器人')
    expect(html).not.toContain('网关不可用')
    expect(html).not.toContain('已连接')
  })

  it('keeps connection and delivery independent', () => {
    expect(channelSummary({ ...weixin, error: true, gatewayReachable: false }).summary).toBe('未绑定')
    expect(channelSummary({ ...qq, gatewayReachable: true }).summary).toContain('未连接 · 暂不可投递')
    expect(channelSummary({ ...qq, gatewayReachable: true, connected: true, deliverable: true, error: false }))
      .toEqual({ summary: '绑定已保存 · 已连接 · 可投递', tone: 'bound' })
    expect(channelSummary({ ...weixin, bound: true, gatewayReachable: false, deliverable: true }).summary)
      .toContain('网关不可用 · 可尝试直发')
  })

  it('does not claim remote delivery for credentials and reports invalid local files', () => {
    expect(channelSummary({ ...weixin, error: true, message: '无法读取本地绑定' }).summary).toBe('绑定状态未知')
    const item = { id: 'apprise-wecom', label: '企业微信机器人', bindingMode: 'credential', error: false, bound: true } as const
    expect(channelSummary(item).summary).toContain('未验证投递')
    expect(channelSummary({ ...item, error: true, bound: false }).summary).toBe('本地配置无效')
    expect(channelSummary({ ...item, bindingMode: 'none' }).summary).toContain('只读')
  })
})
