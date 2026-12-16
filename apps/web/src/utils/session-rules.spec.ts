import { describe, expect, it } from 'vitest'
import { editRule, newRule, readDraft, suggestPaths, templates, toRule } from './session-rules'

describe('session rule editor', () => {
  it.each(['json', 'jsonl'] as const)('round-trips %s drafts without private sample or local controls', format => {
    const rule = newRule(format)
    const draft = { ...rule, notify: true, enabled: true, id: 'not-an-id', sample: 'private', rootId: 'local' }
    expect(readDraft(JSON.stringify(draft))).toEqual(rule)
    expect(toRule(editRule(rule))).toEqual(rule)
  })

  it('does not silently convert invalid numbers or confuse booleans and text', () => {
    const form = editRule(newRule('jsonl'))
    expect(toRule(form).completion.equals).toBe(true)
    form.kind = 'string'
    expect(toRule(form).completion.equals).toBe('true')
    form.kind = 'boolean'
    form.value = '0'
    expect(() => toRule(form)).toThrow(/布尔值/)
    form.kind = 'number'
    expect(toRule(form).completion.equals).toBe(0)
    for (const value of ['', '1_2', '1e999', 'true']) expect(() => toRule({ ...form, value })).toThrow(/数字/)
  })

  it('handles single objects and a guard without inventing optional fields', () => {
    const form = editRule(newRule('json'))
    Object.assign(form, { guard: 'role', expected: 'assistant', records: '', answer: '' })
    const rule = toRule(form)
    expect(rule.where).toEqual([{ field: 'role', equals: 'assistant' }])
    expect(rule).not.toHaveProperty('records')
    expect(rule.fields).not.toHaveProperty('answer')
    expect(readDraft(JSON.stringify(rule))).toEqual(rule)
  })

  it('rejects unrecognized presets and incomplete or unsupported imports', () => {
    const rule = newRule('jsonl')
    for (const update of [
      { preset: 'unsupported' }, { preset: 'codex' }, { version: 2 }, { fields: null },
      { completion: { field: 'status', equals: {} } }, { where: [{ field: 'role', equals: true }] },
    ]) {
      expect(() => readDraft(JSON.stringify({ ...rule, ...update }))).toThrow()
    }
  })

  it('distinguishes base lookups from direct fields, skips large or incomplete samples', () => {
    const json = suggestPaths(templates.json.sample, 'json', 'turns')
    expect(json.row).toContain('result.text')
    expect(json.row).not.toContain('@root.sessionId')
    expect(json.mapped).toContain('@root.sessionId')
    const jsonl = suggestPaths(templates.jsonl.sample, 'jsonl', '')
    expect(jsonl.row).toContain('task.finished')
    expect(jsonl.mapped).toContain('@first.sessionId')
    expect(suggestPaths('{', 'json', '')).toEqual({ row: [], mapped: [] })
    expect(suggestPaths('{"x":"' + 'z'.repeat(66000) + '"}', 'json', '').row).toEqual([])
  })
})
