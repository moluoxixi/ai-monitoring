import { http } from './http'
import type {
  BindingResult,
  BindingStartResult,
  BindingWaitResult,
  ChannelStatus,
  Delivery,
  ExtensionPayload,
  MonitorEvent,
  MonitorStats,
  NotificationSettings,
} from '../types/monitor'

const bindingUrl = (channel: string, action: string, sessionId?: string) =>
  `/api/channels/${encodeURIComponent(channel)}/binding/${action}` + (sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '')

const clientFilter = (client?: string) => client ? '&client=' + encodeURIComponent(client) : ''

export const monitorApi = {
  stats: () => http.get<MonitorStats>('/api/stats'),
  events: (limit = 100, client?: string) => http.get<MonitorEvent[]>(`/api/events?limit=${limit}${clientFilter(client)}`),
  event: (id: number) => http.get<MonitorEvent>(`/api/events/${id}`),
  deliveries: (limit = 200, client?: string) => http.get<Delivery[]>(`/api/deliveries?limit=${limit}${clientFilter(client)}`),
  extensions: () => http.get<ExtensionPayload>('/api/extensions'),
  scanExtensions: () => http.post<ExtensionPayload>('/api/extensions/scan'),
  saveExtensionPreferences: (visibleExtensions: string[]) => http.put<{ visibleExtensions: string[] }>(
    '/api/extensions/preferences', { visibleExtensions },
  ),
  notificationSettings: () => http.get<NotificationSettings>('/api/notification-settings'),
  saveNotificationSettings: (settings: NotificationSettings) => http.put<NotificationSettings>('/api/notification-settings', settings),
  refreshChannels: (force: boolean) => http.get<ChannelStatus[]>(force ? '/api/channels?force=true' : '/api/channels'),
  startBinding: (channel: string, sessionId?: string, signal?: AbortSignal) =>
    http.post<BindingStartResult>(bindingUrl(channel, 'start', sessionId), undefined, signal),
  waitBinding: (channel: string, sessionId: string, signal: AbortSignal) =>
    http.post<BindingWaitResult>(bindingUrl(channel, 'wait', sessionId), undefined, signal),
  bindCredential: (channel: string, credential: string | Record<string, string>) => http.put<BindingResult>(
    `/api/channels/${encodeURIComponent(channel)}/binding`,
    typeof credential === 'string' ? { credential } : { values: credential },
  ),
  cancelBinding: (channel: string, sessionId: string) => http.delete(bindingUrl(channel, 'session', sessionId)),
  unbind: (channel: string) => http.delete<{ removed: boolean }>(`/api/channels/${encodeURIComponent(channel)}/binding`),
  testNotification: (client: string) => http.post<{ channels: string[] }>('/api/test-notification', { client }),
}
