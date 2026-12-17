import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it } from 'vitest'
import type { ExtensionPayload } from '../../types/monitor'
import OverviewSummary from './OverviewSummary.vue'

describe('event overview summary', () => {
  it('separates file enumeration from installation evidence, event totals and display preferences', async () => {
    const payload: ExtensionPayload = {
      channels: [], extensions: [], configurableExtensions: [], visibleExtensions: [],
      device: { os: 'linux', label: 'Linux', container: true },
      scanScope: 'unsupported', scanStatus: 'unavailable', scannedAt: null,
      visibleEventCount: 0, otherEventCount: 11,
      sessionSources: [
        { id: 'codex', enabled: true, files: 341, baselineAt: Date.UTC(2026, 5, 10) },
        { id: 'qoder-cli', enabled: false, files: 28 },
      ],
    }
    const html = await renderToString(createSSRApp({
      render: () => h(OverviewSummary, { payload, recordedCount: 11 }),
    }))
    expect(html).toContain('无法扫描宿主机')
    expect(html).toContain('已发现 341 个会话文件')
    expect(html).toContain('累计记录 11 条事件')
    expect(html).toContain('Codex 自 2026')
    expect(html).toContain('新安装默认只监听 Codex')
    expect(html).toContain('去重入库')
    expect(html).not.toContain('qoder-cli')
  })
})
