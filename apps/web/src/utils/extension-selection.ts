import type { ExtensionCard, ExtensionPayload, MonitorEvent, SessionSourceSummary } from '../types/monitor'

export type EventSourceOption = Pick<ExtensionCard, 'key' | 'label' | 'event_count'>

export const filterExtensionsByKeys = (extensions: ExtensionCard[], keys: string[]): ExtensionCard[] => {
  const allowed = new Set(keys)
  return extensions.filter(extension => allowed.has(extension.key))
}

// A missed installation probe must not override display preferences or hide history.
export const getRecordedSources = (extensions: ExtensionCard[], otherEventCount: number): EventSourceOption[] => {
  const recorded: EventSourceOption[] = extensions.filter(extension => extension.event_count > 0)
  if (otherEventCount > 0) recorded.push({ key: 'other', label: '其他来源', event_count: otherEventCount })
  return recorded
}

export const reconcileVisibleKeys = (visibleKeys: string[], configurableKeys: string[]): string[] => {
  const configurable = new Set(configurableKeys)
  return [...new Set(visibleKeys)].filter(key => configurable.has(key))
}

export const filterEventsByVisibleKeys = (events: MonitorEvent[], visibleKeys: string[]): MonitorEvent[] => {
  const visible = new Set(visibleKeys)
  return events.filter(event => visible.has(event.client))
}

export const detectionLabel = (
  { extensions, scanScope, scannedAt, scanStatus }: Pick<ExtensionPayload, 'extensions' | 'scanScope' | 'scannedAt' | 'scanStatus'>,
): string => {
  if (scanScope !== 'host') return '无法扫描宿主机'
  if (!scannedAt) return '正在检测客户端'
  if (scanStatus === 'unavailable') return '客户端扫描不可用'
  const count = extensions.filter(item => item.runtime !== 'custom' && item.detected).length
  return '已检测 ' + count + ' 个客户端' + (scanStatus === 'degraded' ? '（部分可用）' : '')
}

export const sessionFileLabel = (sources: SessionSourceSummary[]): string => {
  const enabled = sources.filter(source => source.enabled)
  if (!enabled.length) return '会话文件监听已关闭'
  if (enabled.every(source => source.files === undefined)) return '会话文件数待确认'
  const count = enabled.reduce((sum, source) => sum + (source.files ?? 0), 0)
  return '已发现 ' + count + ' 个会话文件' + (enabled.some(source => source.files === undefined) ? '（部分来源）' : '')
}

export const sessionStartLabel = (source: SessionSourceSummary): string => {
  if (!source.enabled) return '文件监听已关闭'
  if (source.baselineAt === undefined) return '已启用文件监听，起始时间未记录'
  const start = new Date(source.baselineAt).toLocaleString('zh-CN', { hour12: false })
  return '自 ' + start + ' 起计入新增记录'
}
