import { describe, expect, it } from 'vitest'
import type { ExtensionCard, MonitorEvent } from '../types/monitor'
import {
  detectionLabel, filterEventsByVisibleKeys, filterExtensionsByKeys, getRecordedSources, reconcileVisibleKeys,
  sessionFileLabel, sessionStartLabel,
} from './extension-selection'

const extension = (key: string, detected: boolean): ExtensionCard => ({
  key,
  product: key,
  runtime: key.endsWith('cli') ? 'cli' : 'desktop',
  label: key,
  adapter: {
    id: key,
    active: true,
    capabilities: { completed: true, failed: true, interrupted: false, toolFailed: false, tracing: false },
  },
  event_count: 0,
  detected,
  cliAvailable: key.endsWith('cli'),
  running: false,
  monitorConfigured: false,
  monitorVerified: false,
  lastVerifiedAt: null,
  verificationSource: null,
  detectionSignals: detected ? ['installed'] : [],
})

const extensions = [extension('codex-cli', true), extension('cursor-desktop', false)]

describe('extension selection', () => {
  it('uses the server-provided configurable set instead of the full directory', () => {
    expect(filterExtensionsByKeys(extensions, ['codex-cli'])).toEqual([extensions[0]])
    expect(reconcileVisibleKeys(['codex-cli', 'cursor-desktop'], ['codex-cli'])).toEqual(['codex-cli'])
  })

  it('keeps configured, verified and historical platforms without claiming installation', () => {
    const cards = [
      ...extensions,
      { ...extension('claude-desktop', false), monitorConfigured: true },
      { ...extension('qoder-cli', false), monitorVerified: true },
      { ...extension('codex-desktop', false), event_count: 11 },
    ]
    const visible = ['codex-cli', 'claude-desktop', 'qoder-cli', 'codex-desktop']
    expect(filterExtensionsByKeys(cards, visible).map(item => item.key)).toEqual(visible)
    const snapshot = { extensions: cards, scanScope: 'host', scanStatus: 'reliable', scannedAt: '2026-05-02' }
    expect(detectionLabel(snapshot)).toBe('已检测 1 个客户端')
    expect(detectionLabel({ ...snapshot, scannedAt: null })).toContain('正在检测')
    expect(detectionLabel({ ...snapshot, scanStatus: 'degraded' })).toContain('部分可用')
    expect(detectionLabel({ ...snapshot, scanStatus: 'unavailable' })).toContain('不可用')
    expect(detectionLabel({ ...snapshot, scanScope: 'unsupported' })).toContain('无法扫描宿主机')
  })

  it('makes historical and unclassified sources accessible without changing preferences', () => {
    const cards = [...extensions, { ...extension('custom-retired', false), event_count: 2 }]
    expect(getRecordedSources(cards, 3).map(item => [item.key, item.event_count]))
      .toEqual([['custom-retired', 2], ['other', 3]])
    expect(getRecordedSources(extensions, 0)).toEqual([])
  })

  it('counts only enabled file sources and distinguishes pending counts and missing baselines', () => {
    const source = { id: 'codex', files: 341, enabled: true, baselineAt: Date.UTC(2026, 5, 1) }
    const inactive = { id: 'qoder-cli', files: 12, enabled: false }
    expect(sessionFileLabel([source, inactive])).toBe('已发现 341 个会话文件')
    expect(sessionFileLabel([{ ...source, files: 0 }])).toBe('已发现 0 个会话文件')
    expect(sessionFileLabel([inactive])).toContain('已关闭')
    expect(sessionFileLabel([{ ...source, files: undefined }])).toContain('待确认')
    expect(sessionFileLabel([source, { id: 'x', enabled: true }])).toContain('部分来源')
    expect(sessionStartLabel(source)).toContain('2026')
    expect(sessionStartLabel({ id: 'codex', enabled: true })).toContain('起始时间未记录')
    expect(sessionStartLabel(inactive)).toContain('已关闭')
  })

  it('filters the message overview with the same visible platform keys', () => {
    const base = {
      source_event_id: '1', source: 'mock', kind: 'complete', status: 'completed',
      title: 'mock', message: 'mock', error_code: null, metadata: {}, created_at: '',
    }
    const events: MonitorEvent[] = [
      { ...base, id: 1, client: 'codex-cli' },
      { ...base, id: 2, client: 'cursor-desktop' },
    ]

    expect(filterEventsByVisibleKeys(events, ['codex-cli'])).toEqual([events[0]])
    expect(filterEventsByVisibleKeys(events, [])).toEqual([])
  })
})
