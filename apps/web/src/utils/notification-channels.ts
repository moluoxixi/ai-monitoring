import type { ChannelStatus } from '../types/monitor'

const supported = ['openclaw-weixin', 'openclaw-qq', 'apprise-wecom', 'apprise-webhook']

// Ignore stale responses from older servers, including duplicate bindings.
export const notificationChannels = (items: ChannelStatus[]) =>
  supported.flatMap(id => items.find(channel => channel.id === id) ?? [])
