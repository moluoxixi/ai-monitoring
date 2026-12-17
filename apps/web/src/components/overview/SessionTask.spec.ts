import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it, vi } from 'vitest'
import type { CodexTask } from '../../types/codex-history'
import SessionTask from './SessionTask.vue'

vi.mock('element-plus/es/components/base/style/css', () => ({}))
vi.mock('element-plus/es/components/icon/style/css', () => ({}))

const renderTask = (patch: Partial<CodexTask>) => {
  const task: CodexTask = {
    turn_id: 't1', task_summary: '检查历史', answer_text: '<script>demo</script>', status: 'completed',
    created_at: '', event_id: null, error_code: null, failure_message: '', ...patch,
  }
  return renderToString(createSSRApp({
    render: () => h(SessionTask, { task, time: '2026/01/01', channels: [], expanded: true }),
  }))
}

describe('session task details', () => {
  it('escapes historic content and only links notification status for recorded events', async () => {
    const html = await renderTask({})
    expect(html).toContain('检查历史')
    expect(html).toContain('任务结果')
    expect(html).toContain('&lt;script&gt;demo&lt;/script&gt;')
    expect(html).not.toContain('通知状态')
    const linked = await renderTask({ event_id: 9 })
    expect(linked).toContain('查看通知状态')
    expect(linked).not.toContain('无投递记录')
  })

  it('distinguishes in-progress, failed and interrupted tasks without presenting an answer', async () => {
    const running = await renderTask({ status: 'running' })
    expect(running).toContain('进行中')
    expect(running).not.toContain('任务结果')
    expect(await renderTask({ status: 'failed', error_code: 'ERR_EXAMPLE' })).toContain('ERR_EXAMPLE')
    const interrupted = await renderTask({ status: 'interrupted', failure_message: '任务已取消' })
    expect(interrupted).toContain('中断原因')
    expect(interrupted).toContain('任务已取消')
    expect(interrupted).not.toContain('demo')
  })
})
