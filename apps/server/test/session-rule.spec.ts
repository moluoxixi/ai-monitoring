import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import {
  matchCustom, matchesCompletion, matchesFile, parseRule, previewRule, snapshotRows,
} from '../src/session-sources/session-rule';
import type { SessionRule } from '../src/session-sources/session-source.types';

const codex: SessionRule = {
  version: 1, name: 'Codex', preset: 'codex', root: '~/.codex/sessions', pattern: '**/*.jsonl', format: 'jsonl',
  completion: { field: 'payload.type', equals: 'task_complete' },
};
const jsonl: SessionRule = {
  ...codex, name: '本地任务', preset: 'custom', root: 'C:\\work\\sessions',
  completion: { field: 'task.finished', equals: true },
  fields: { sessionId: '@first.sessionId', turnId: 'task.id', answer: 'answer' },
};
const json: SessionRule = {
  ...jsonl, format: 'json', root: '/home/example', pattern: 'session*.json', records: 'turns',
  completion: { field: 'status', equals: 'done' },
  fields: { sessionId: '@root.sessionId', turnId: 'id', answer: 'result.0.text' },
};
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\r\n');
const event = (type: string, extra = {}) => ({ type: 'event_msg', payload: { type, turn_id: 't1', ...extra } });
const owner = { type: 'session_meta', payload: { id: 'thread-01', source: 'cli' } };
const assistant = (id: string, reason = 'end_turn') => ({
  type: 'assistant', sessionId: 's1',
  message: { id, role: 'assistant', stop_reason: reason, content: [{ type: 'text', text: '检查完成' }] },
});

describe('session rule validation and matching', () => {
  it('accepts only versioned rules with bounded own property paths and exact keys', () => {
    for (const rule of [codex, jsonl, json]) expect(parseRule(rule)).toEqual(rule);
    for (const changes of [
      { version: '1' }, { preset: 'unknown' }, { name: ' ' }, { format: 'sqlite' }, { root: '../' },
      { root: '/home/../user' }, { root: '~/$USER' }, { root: 'D:\\*' }, { reply: true },
      { records: '$' }, { fields: null }, { fields: { ...jsonl.fields, script: 'return id' } },
      { completion: { ...jsonl.completion, eval: true } }, { completion: { field: 'x', equals: null } },
      { completion: { field: 'x', equals: [] } }, { completion: { field: 'x', equals: Infinity } },
      { completion: { field: 'x', equals: 'a'.repeat(4097) } }, { where: [{ field: 'x', equals: '文'.repeat(1500) }] },
      { completion: { field: 'x', equals: '  ' } }, { where: [{ field: 'role', equals: true }] },
      { where: Array(2).fill({ field: 'ok', equals: 'true' }) }, { preset: 'codex' },
      { fields: { ...jsonl.fields, sessionId: '@root.id' } },
      { completion: { field: '@first.complete', equals: true } },
      ...['payload.__proto__', 'constructor', 'a.prototype.b', 'array[0]', 'a..b', 'x'.repeat(65),
        'a.'.repeat(12) + 'b'].map(turnId => ({ fields: { ...jsonl.fields, turnId } })),
      ...['../*.jsonl', 'a/**/b.jsonl', '*.*.jsonl', '**/a*b.jsonl', '*.json', 'a?.jsonl'].map(pattern => ({ pattern })),
    ]) {
      expect(() => parseRule({ ...jsonl, ...changes })).toThrow(BadRequestException);
    }
    expect(() => parseRule({ ...codex, format: 'json', pattern: '*.json' })).toThrow(BadRequestException);
    expect(() => parseRule({ ...json, records: '@root.turns' })).toThrow(BadRequestException);
  });

  it('matches only relative file names, with explicit recursion and no traversal', () => {
    const rule = parseRule({ ...codex, pattern: '**/rollout-*.jsonl' });
    expect(matchesFile(rule, 'rollout-a.jsonl')).toBe(true);
    expect(matchesFile(rule, '2026\\01\\rollout-1.jsonl')).toBe(true);
    for (const path of ['../rollout-a.jsonl', '/rollout-a.jsonl', 'C:\\rollout-a.jsonl', 'a//rollout-a.jsonl',
      'a/./rollout-a.jsonl', 'a.jsonl', 'rollout-a.jsonl.zip']) expect(matchesFile(rule, path)).toBe(false);
    expect(matchesFile(json, 'child/session.json')).toBe(false);
    expect(matchesFile(json, 'session.json')).toBe(true);
    expect(matchesFile(parseRule({ ...json, pattern: 'session.json' }), 'session2.json')).toBe(false);
    expect(matchesFile({ ...codex, preset: 'claude-desktop' }, 'foo-audit.jsonl')).toBe(false);
  });

  it('applies strict equality, a simultaneous guard, first-row IDs and duplicate detection', () => {
    const rule = parseRule({ ...jsonl, where: [{ field: 'role', equals: 'assistant' }] });
    const done = { role: 'assistant', task: { id: 0, finished: true }, answer: '不会在预览回显' };
    const sample = '\n' + lines({ sessionId: ' s1 ' }, { ...done, task: { finished: 'true' } },
      { ...done, role: 'tool' }, done, done);
    const { results } = previewRule(rule, 'events.jsonl', sample);
    expect(results).toEqual([
      { line: 2, skip: '缺少 task.finished' }, { line: 3, skip: '完成值类型不同' },
      { line: 4, skip: '附加条件不符' }, { line: 5, hit: '会话 s1 · 回合 0 · 有回答' },
      { line: 6, skip: '重复终态，已合并' },
    ]);
    expect(matchesCompletion(rule, Object.create(done))).toBe(false);
    expect(matchCustom(rule, done, { sessionId: Number.MAX_SAFE_INTEGER + 1 })).toHaveProperty('skip');
    expect(matchCustom(rule, done, { sessionId: 'x'.repeat(513) })).toHaveProperty('skip');
    expect(matchCustom(rule, { ...done, answer: { text: '私密' } }, { sessionId: 1 })).toEqual({ session: '1', turn: '0' });
  });

  it('handles root objects, nested arrays and top-level snapshot arrays', () => {
    const row = { id: 'a', status: 'done', result: [{ text: '检查完成' }] };
    const base = { sessionId: 0, turns: [{ ...row, status: 'running' }, row] };
    expect(previewRule(json, 'session.json', JSON.stringify(base)).results).toEqual([
      { line: 1, skip: '未满足完成条件' }, { line: 2, hit: '会话 0 · 回合 a · 有回答' },
    ]);
    expect(matchCustom(json, row, base)).toEqual({ session: '0', turn: 'a', answer: '检查完成' });
    expect(snapshotRows({ ...json, records: '$' }, [row])).toEqual([row]);
    expect(snapshotRows({ ...json, records: undefined }, row)).toEqual([row]);
    expect(() => snapshotRows(json, { turns: [false] })).toThrow(BadRequestException);
    expect(() => snapshotRows(json, row)).toThrow(BadRequestException);
    expect(() => snapshotRows(json, { turns: Array(2001).fill(row) })).toThrow(BadRequestException);
  });
});

describe('sample preview', () => {
  it('bounds UTF-8 bytes and record count, diagnoses bad input without echoing the sample', () => {
    for (const sample of ['', '[]', 'null', '中'.repeat(350000), '{}\n'.repeat(1001)]) {
      expect(() => previewRule(jsonl, 'events.jsonl', sample)).toThrow(BadRequestException);
    }
    expect(() => previewRule(jsonl, 'events.jsonl', '{}\n\n{"private":')).toThrow('第 3 行不是完整的 JSON');
    expect(() => previewRule(jsonl, 'events.json', '{}')).toThrow('样本文件名');
    expect(() => previewRule(json, 'session.json', '{"turns":')).toThrow('JSON 格式');
    expect(() => previewRule(codex, '/home/user/sessions/real.jsonl', lines(owner))).toThrow('相对文件名');
    expect(() => previewRule(codex, '../real.jsonl', lines(owner))).toThrow('相对文件名');
  });

  it('uses Codex owner and fork rules, supports aliases and never counts errors/interrupts as successful', () => {
    const sample = lines(owner, event('task_started'), event('agent_message', { message: '报告' }),
      event('turn_complete'), event('turn_aborted'), event('task_complete', { error: { message: '失败' } }));
    const { results } = previewRule(codex, 'rollout.jsonl', sample);
    expect(results.filter(r => r.hit)).toEqual([{ line: 4, hit: '会话 thread-01 · 回合 t1 · 有回答' }]);
    expect(results.filter(r => r.other)).toHaveLength(2);
    for (const marker of [{ source: { subagent: {} } }, { forked_from_id: 'parent' }]) {
      const blocked = lines({ ...owner, payload: { ...owner.payload, ...marker } }, owner, event('task_complete'));
      expect(previewRule(codex, 'x.jsonl', blocked).results.every(r => r.skip)).toBe(true);
    }
    const narrow = { ...codex, completion: { field: 'payload.accepted', equals: true } };
    const blocked = lines(owner, event('task_started', { accepted: true }), event('task_complete'));
    expect(previewRule(narrow, 'x.jsonl', blocked).results.every(r => r.skip)).toBe(true);
  });

  it('honors Desktop main-chain and Qoder CLI markers, excluding Quest and tool turns', () => {
    const completion = { field: 'message.stop_reason', equals: 'end_turn' };
    const claude = parseRule({ ...codex, preset: 'claude-desktop', completion });
    const qoder = parseRule({ ...codex, preset: 'qoder-cli', completion });
    const first = { type: 'user', sessionId: 's1', message: { role: 'user', content: '运行检查' } };
    const desktop = lines({ ...first, entrypoint: 'claude-desktop-3p' }, { ...assistant('x'), isSidechain: true }, assistant('a2'));
    expect(previewRule(claude, 'desktop.jsonl', desktop).results.filter(r => r.hit)).toEqual([
      { line: 3, hit: '会话 s1 · 回合 a2 · 有回答' },
    ]);
    const cli = lines({ ...first, entrypoint: 'cli' }, assistant('a1', 'tool_use'), assistant('a2', 'END_TURN'));
    expect(previewRule(qoder, 'cli.jsonl', cli).results.filter(r => r.hit)).toEqual([
      { line: 3, hit: '会话 s1 · 回合 a2 · 有回答' },
    ]);
    expect(previewRule(qoder, 'cli.jsonl', cli.replaceAll('s1', 's1.session.execution')).results.every(r => r.skip)).toBe(true);
  });
});
