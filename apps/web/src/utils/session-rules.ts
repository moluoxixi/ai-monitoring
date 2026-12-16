import type { SessionFormat, SessionRule, SessionTemplate } from '../types/session-source'

const lines = (...rows: unknown[]) => rows.map(item => JSON.stringify(item)).join('\n')
const assistant = (id: string, text: string, reason = 'end_turn') => ({
  type: 'assistant', sessionId: 's1',
  message: { id, role: 'assistant', stop_reason: reason, content: [{ type: 'text', text }] },
})

export const templates = {
  codex: {
    label: 'Codex', filename: 'rollout-example.jsonl',
    note: 'Codex 先校验主线程和回合状态，再匹配完成字段。中断、报错和子代理记录不计入完成。',
    sample: lines(
      { type: 'session_meta', payload: { id: 'thread-01', source: 'cli' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: '正在检查' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: '检查完成' } },
    ),
  },
  'claude-desktop': {
    label: 'Claude Desktop', filename: 'desktop.jsonl',
    note: '仅匹配 Desktop 主会话中有可见回答和稳定消息 ID 的助手记录。旁支和工具调用不会触发完成。',
    sample: lines(
      { type: 'user', sessionId: 's1', entrypoint: 'claude-desktop-3p', message: { role: 'user', content: '运行检查' } },
      { ...assistant('a1', '旁支结果'), isSidechain: true },
      assistant('a2', '检查完成'),
    ),
  },
  'qoder-cli': {
    label: 'Qoder CLI', filename: 'cli.jsonl',
    note: '仅匹配 CLI 主会话的可见回答。Desktop 和 Quest 还需通过 agent.log 确认完成。',
    sample: lines(
      { type: 'user', sessionId: 's1', entrypoint: 'cli', message: { role: 'user', content: '运行检查' } },
      assistant('a1', '正在调用工具', 'tool_use'),
      assistant('a2', '检查完成'),
    ),
  },
  json: {
    label: '自定义 JSON', filename: 'session.json',
    note: '每次读取完整快照。同一会话和回合只匹配一次。单个对象请留空记录数组路径。',
    sample: JSON.stringify({ sessionId: 's1', turns: [
      { id: 't1', status: 'running' }, { id: 't2', status: 'done', result: { text: '检查完成' } },
    ] }, null, 2),
  },
  jsonl: {
    label: '自定义 JSONL', filename: 'events.jsonl',
    note: '按行匹配，完成值的类型必须一致。试配可省略末尾换行，实际监听等完整行写入后才处理。',
    sample: lines(
      { sessionId: 's1' }, { task: { id: 't1', finished: false } },
      { task: { id: 't1', finished: true }, answer: '检查完成' },
      { task: { id: 't1', finished: true }, answer: '检查完成' },
    ),
  },
} satisfies Record<SessionTemplate, { label: string; filename: string; note: string; sample: string }>

export const newRule = (format: SessionFormat): SessionRule => ({
  version: 1, preset: 'custom', name: templates[format].label, root: '~/my-agent/sessions',
  pattern: '**/*.' + format, format,
  ...format === 'json' ? {
    completion: { field: 'status', equals: 'done' }, records: 'turns',
    fields: { sessionId: '@root.sessionId', turnId: 'id', answer: 'result.text' },
  } : {
    completion: { field: 'task.finished', equals: true },
    fields: { sessionId: '@first.sessionId', turnId: 'task.id', answer: 'answer' },
  },
})

export const templateFor = (rule: SessionRule) => rule.preset === 'custom' ? rule.format : rule.preset

// Keep the type selector separate so an incomplete numeric input cannot silently become zero.
export const editRule = (rule: SessionRule) => ({
  preset: rule.preset,
  name: rule.name,
  root: rule.root,
  pattern: rule.pattern,
  format: rule.format,
  records: rule.records ?? '',
  field: rule.completion.field,
  kind: typeof rule.completion.equals,
  value: String(rule.completion.equals),
  guard: rule.where?.[0]?.field ?? '',
  expected: rule.where?.[0]?.equals ?? '',
  sessionId: rule.fields?.sessionId ?? '',
  turnId: rule.fields?.turnId ?? '',
  answer: rule.fields?.answer ?? '',
})

export type RuleFields = ReturnType<typeof editRule>

const parseValue = (kind: string, raw: string): string | boolean | number => {
  const value = raw.trim()
  if (kind === 'string') return value
  if (kind === 'boolean' && (value === 'true' || value === 'false')) return value === 'true'
  if (kind === 'number' && /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value))) return Number(value)
  throw new Error(kind === 'boolean' ? '布尔值应为 true 或 false' : '请填写有效数字')
}

export const toRule = (form: RuleFields): SessionRule => {
  const rule: SessionRule = {
    version: 1, preset: form.preset, name: form.name.trim(), root: form.root, pattern: form.pattern.trim(),
    format: form.format, completion: { field: form.field.trim(), equals: parseValue(form.kind, form.value) },
  }
  if (form.preset === 'custom') {
    if (form.format === 'json' && form.records.trim()) rule.records = form.records.trim()
    if (form.guard.trim() || form.expected.trim()) rule.where = [{ field: form.guard.trim(), equals: form.expected.trim() }]
    rule.fields = { sessionId: form.sessionId.trim(), turnId: form.turnId.trim() }
    if (form.answer.trim()) rule.fields.answer = form.answer.trim()
  }
  return rule
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Only copy editable rule fields. File contents cannot set IDs, grants, sample data or notification flags.
export const readDraft = (text: string): SessionRule => {
  const data: unknown = JSON.parse(text)
  if (!record(data) || data.version !== 1
    || !['codex', 'qoder-cli', 'claude-desktop', 'custom'].includes(String(data.preset)) || typeof data.preset !== 'string'
    || (data.format !== 'json' && data.format !== 'jsonl') || (data.preset !== 'custom' && data.format !== 'jsonl')
    || typeof data.name !== 'string' || typeof data.pattern !== 'string' || typeof data.root !== 'string'
    || !record(data.completion) || typeof data.completion.field !== 'string'
    || !['string', 'boolean', 'number'].includes(typeof data.completion.equals)
    || (data.records !== undefined && (data.format !== 'json' || typeof data.records !== 'string'))
    || (data.where !== undefined && (!Array.isArray(data.where) || data.where.length > 1 || data.where.some(condition =>
      !record(condition) || typeof condition.field !== 'string' || typeof condition.equals !== 'string')))
    || (data.preset === 'custom' && (!record(data.fields) || typeof data.fields.sessionId !== 'string'
      || typeof data.fields.turnId !== 'string' || (data.fields.answer !== undefined && typeof data.fields.answer !== 'string')))
    || (data.preset !== 'custom' && (data.fields !== undefined || data.where !== undefined))) {
    throw new Error('请选择版本 1 的会话规则 JSON 文件')
  }
  return toRule(editRule(data as unknown as SessionRule))
}

// Suggestions are local and bounded. Only the service decides whether the sample matches.
export const suggestPaths = (sample: string, format: SessionFormat, records: string) => {
  const keys = new Set<string>()
  let budget = 300
  const walk = (node: unknown, prefix = '', depth = 0) => {
    if (!record(node) || depth >= 6 || budget <= 0) return
    for (const [key, child] of Object.entries(node)) {
      if (--budget <= 0 || keys.size >= 80) break
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) continue
      if (record(child)) walk(child, prefix + key + '.', depth + 1)
      else if (!Array.isArray(child)) keys.add(prefix + key)
    }
  }
  try {
    if (sample.length > 65536) return { row: [], mapped: [] }
    const rows: unknown = format === 'jsonl' ? sample.trim().split('\n').filter(line => line.trim()) : JSON.parse(sample)
    const base: unknown = format === 'jsonl' && Array.isArray(rows) ? JSON.parse(rows[0]) : rows
    let items: unknown = rows
    if (format === 'json' && records && records !== '$') {
      for (const key of records.split('.')) items = record(items) && Object.hasOwn(items, key) ? items[key] : undefined
    }
    for (const row of Array.isArray(items) ? items.slice(-30) : [items]) walk(format === 'jsonl' ? JSON.parse(row) : row)
    const row = [...keys]
    walk(base, format === 'json' ? '@root.' : '@first.')
    return { row, mapped: [...keys] }
  } catch {
    return { row: [], mapped: [] }
  }
}
