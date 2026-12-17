import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import {
  appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelsService } from '../src/channels/channels.service';
import { AppConfigService } from '../src/config/app-config.service';
import { DatabaseService } from '../src/database/database.service';
import * as parser from '../src/events/codex-session-parser';
import { CodexSessionWatcherService } from '../src/events/codex-session-watcher.service';
import type { EventIngestionService } from '../src/events/event-ingestion.service';
import { normalizeEvent } from '../src/events/event-normalizer';
import { ExtensionsService } from '../src/extensions/extensions.service';
import * as files from '../src/session-sources/safe-file';
import { SessionSourcesService } from '../src/session-sources/session-sources.service';
import { SessionsController } from '../src/sessions/sessions.controller';
import { SessionsService } from '../src/sessions/sessions.service';

const time = (n: number) => new Date(Date.UTC(2020, 0, 1, 0, n)).toISOString();
const meta = (id: string, extra = {}) => ({
  timestamp: time(0), type: 'session_meta', payload: { id, source: 'cli', ...extra },
});
const event = (type: string, turn_id: string, extra = {}, n = 1) => ({
  timestamp: time(n), type: 'event_msg', payload: { type, turn_id, ...extra },
});
const prompt = (text: string) => ({
  type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text }],
  },
});
const complete = (turn: string, n: number, answer = 'answer') =>
  event('task_complete', turn, { last_agent_message: answer }, n);
const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const zstd = (...rows: unknown[]) => zstdCompressSync(jsonl(...rows));

describe('read-only Codex session history', () => {
  let temp: string, root: string, archive: string, path: string, other: string;
  let config: AppConfigService, sources: SessionSourcesService, database: DatabaseService;
  let service: SessionsService, api: SessionsController;

  function start() {
    sources = new SessionSourcesService(config);
    database = new DatabaseService(config, new ExtensionsService());
    service = new SessionsService(sources, database, config);
    api = new SessionsController(service);
  }

  function stop() {
    service.onModuleDestroy();
    database.onModuleDestroy();
  }

  beforeEach(() => {
    temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'codex-history-')));
    root = join(temp, 'sessions');
    archive = join(temp, 'archived_sessions');
    other = join(temp, 'other');
    path = join(root, 'rollout.jsonl');
    mkdirSync(root);
    mkdirSync(other);
    vi.stubEnv('CODEX_HOME', temp);
    vi.stubEnv('AIMONITOR_DATA_ROOT', temp);
    vi.stubEnv('AIMONITOR_DB_PATH', join(temp, 'history.sqlite'));
    vi.stubEnv('AIMONITOR_CODEX_SESSIONS_PATH', '');
    vi.stubEnv('AIMONITOR_CLAUDE_DESKTOP_TRANSCRIPTS_PATH', join(temp, 'claude'));
    vi.stubEnv('AIMONITOR_QODER_SESSIONS_PATH', join(temp, 'qoder'));
    vi.stubEnv('AIMONITOR_SESSION_ROOTS', JSON.stringify([other]));
    vi.stubEnv('AIMONITOR_DESKTOP_PICKER', '');
    vi.stubEnv('AIMONITOR_INGEST_TOKEN', '');
    vi.stubEnv('AIMONITOR_REPLY_TOKEN', '');
    config = new AppConfigService();
    start();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    stop();
    rmSync(temp, { recursive: true, force: true });
  });

  async function list(query = {}) {
    let page = await api.list(query);
    while (page.indexing) page = await api.list(query);
    return page;
  }

  it('pages and searches pre-install rollouts beyond 100, including meta-only sessions and restarts', async () => {
    const dir = join(root, '2020', '01', '01');
    mkdirSync(dir, { recursive: true });
    for (let n = 1; n <= 105; n++) {
      writeFileSync(join(dir, n + '.jsonl'), jsonl(meta('thread-' + n), prompt('问题 ' + n), complete('t', n)));
    }
    writeFileSync(path, jsonl({ ...meta(''), payload: { thread_id: 'empty', source: 'vscode' } }));
    const insert = vi.spyOn(database, 'insertEvent');
    const checkpoint = vi.spyOn(database, 'commitSessionFile');
    const first = await list({ limit: '100' });
    expect(first).toMatchObject({ total: 106, has_more: true, offset: 0, limit: 100, diagnostic: '' });
    expect(first.items[0]).toEqual({
      thread_id: 'thread-105', client: 'codex-cli', task_count: 1, updated_at: time(105),
      task_summary: '问题 105', latest_status: 'completed',
    });
    expect(JSON.stringify(first)).not.toMatch(/answer|rollout|jsonl/);
    const second = await list({ offset: '100', limit: '100' });
    expect(second.items).toHaveLength(6);
    expect(second.items.at(-1)).toMatchObject({ thread_id: 'empty', client: 'codex-desktop', task_count: 0 });
    expect(second.has_more).toBe(false);
    expect((await list({ q: 'THREAD-105' })).items).toEqual([first.items[0]]);
    expect((await list({ q: '问题 97' })).total).toBe(1);
    expect((await api.detail('thread-1', {})).items[0]).toMatchObject({ event_id: null, answer_text: 'answer' });
    expect((await api.detail('empty', {})).items).toEqual([]);
    expect(insert).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    stop();
    start();
    expect(await list({ limit: '100' })).toEqual(first);
    expect(database.listEvents()).toEqual([]);
    expect(database.listDeliveries()).toEqual([]);
  });

  it('pages 105 active plus 5 archived threads from the standard CODEX_HOME without replaying any history', async () => {
    expect(config.codexSessionsPath).toBe(root);
    expect(config.codexArchivedSessionsPath).toBe(archive);
    mkdirSync(archive);
    for (let n = 1; n <= 105; n++) {
      writeFileSync(join(root, n + '.jsonl'), jsonl(meta('live-' + n), complete('t', n)));
    }
    for (let n = 1; n <= 5; n++) {
      writeFileSync(join(archive, n + '.jsonl'), jsonl(
        meta('archived-' + n), prompt('已归档 ' + n), complete('t', -n, '历史回答 ' + n),
      ));
    }
    const insert = vi.spyOn(database, 'insertEvent');
    const checkpoint = vi.spyOn(database, 'commitSessionFile');
    const first = await list({ limit: '100' });
    const last = await list({ limit: '100', offset: '100' });
    expect(first).toMatchObject({ total: 110, has_more: true, diagnostic: '' });
    expect(last).toMatchObject({ total: 110, has_more: false });
    expect(new Set([...first.items, ...last.items].map(item => item.thread_id)).size).toBe(110);
    expect(last.items.slice(5).map(item => item.thread_id)).toEqual([
      'archived-1', 'archived-2', 'archived-3', 'archived-4', 'archived-5',
    ]);
    expect((await list({ q: '已归档' })).total).toBe(5);
    expect(JSON.stringify(last)).not.toMatch(/历史回答|archived_sessions|jsonl/);
    expect((await api.detail('archived-5', {})).items[0]).toMatchObject({
      turn_id: 't', task_summary: '已归档 5', answer_text: '历史回答 5', event_id: null,
    });
    expect(sources.get('codex')?.rule.root).toBe(root);
    expect(sources.catalog().roots.some(grant => grant.path === archive)).toBe(false);
    expect(insert).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(database.listEvents()).toEqual([]);
    expect(database.listDeliveries()).toEqual([]);
  });

  it('pages and searches mixed JSONL and Zstandard history without ingesting compressed records', async () => {
    const dir = join(root, '2020', '01', '01');
    mkdirSync(dir, { recursive: true });
    mkdirSync(archive);
    writeFileSync(path, jsonl(meta('plain'), complete('t', 1)));
    writeFileSync(join(dir, 'rollout-live.jsonl.zst'), zstd(meta('live'), prompt('普通目录'), complete('t', 3, '回答')));
    writeFileSync(join(archive, 'rollout-child.jsonl.zst'), zstd(
      meta('child', { source: { subagent: { thread_spawn: { parent_thread_id: 'live' } } } }), complete('hidden', 5),
    ));
    const answer = '长'.repeat(100_000) + '跨帧结果';
    const bytes = Buffer.from(jsonl(
      meta('archived', { source: 'vscode' }), prompt('归档关键词'),
      event('agent_message', 'one', { message: answer }), complete('one', 1, ''),
      event('task_started', 'internal'), prompt('<subagent_notification>hidden</subagent_notification>'),
      complete('internal', 4), prompt('第二题'), complete('two', 2, '结果 token=abc'),
    ).trimEnd());
    // Streaming writers may omit the expanded size, split UTF-8 across frames and omit the final LF.
    const cut = bytes.indexOf('跨') + 1;
    writeFileSync(join(archive, 'rollout-archived.jsonl.zst'), Buffer.concat([
      zstdCompressSync(bytes.subarray(0, cut), { params: { [constants.ZSTD_c_contentSizeFlag]: 0 } }),
      zstdCompressSync(bytes.subarray(cut)),
    ]));
    const checkpoint = vi.spyOn(database, 'commitSessionFile');
    const first = await list({ limit: '2' });
    expect(first).toMatchObject({ total: 3, diagnostic: '', has_more: true, items: [
      { thread_id: 'live', task_count: 1 }, { thread_id: 'archived', client: 'codex-desktop', task_count: 2 },
    ] });
    const open = vi.spyOn(files, 'openSessionFile');
    expect((await list({ offset: '2' })).items).toMatchObject([{ thread_id: 'plain' }]);
    expect((await list({ q: '归档关键词' })).items).toEqual([first.items[1]]);
    expect((await list({ q: 'LIVE' })).items).toEqual([first.items[0]]);
    expect(open).not.toHaveBeenCalled();
    expect((await api.detail('live', {})).items[0]?.answer_text).toBe('回答');
    const latest = await api.detail('archived', { limit: '1' });
    expect(latest).toMatchObject({
      total: 2, has_more: true, items: [{ turn_id: 'two', answer_text: '结果 token=<redacted>', event_id: null }],
    });
    const older = await api.detail('archived', { limit: '1', offset: '1' });
    expect(older.items[0]?.answer_text).toBe(answer.slice(-24_000));
    expect((await api.detail('archived', {})).items).toEqual([...latest.items, ...older.items]);
    expect(checkpoint).not.toHaveBeenCalled();
    expect(database.listEvents()).toEqual([]);
    expect(database.listDeliveries()).toEqual([]);
  });

  it('keeps one thread and each answer when plain and compressed copies overlap, move or switch formats', async () => {
    const first = jsonl(meta('move'), prompt('原题'), complete('one', 1, '原回答'));
    const both = first + jsonl(prompt('新题'), complete('two', 2, '新回答'));
    writeFileSync(path, first);
    expect(await list()).toMatchObject({ total: 1, items: [{ task_count: 1 }] });
    const compressed = path + '.zst';
    writeFileSync(compressed, zstdCompressSync(both));
    expect(await list()).toMatchObject({ total: 1, items: [{ task_count: 2 }] });
    rmSync(path);
    mkdirSync(archive);
    const moved = join(archive, 'rollout.jsonl.zst');
    renameSync(compressed, moved);
    const archived = await api.detail('move', {});
    expect(archived.items).toMatchObject([
      { turn_id: 'two', answer_text: '新回答' }, { turn_id: 'one', answer_text: '原回答' },
    ]);
    writeFileSync(path, both);
    await list();
    const open = vi.spyOn(files, 'openSessionFile');
    expect(await api.detail('move', {})).toEqual(archived);
    expect(open.mock.calls).toEqual([[root, path]]);
    rmSync(moved);
    expect(await api.detail('move', {})).toEqual(archived);
    expect(database.listEvents()).toEqual([]);
    expect(database.listDeliveries()).toEqual([]);
  });

  it('keeps compressed rollouts out of the live reader even when they contain current timestamps', async () => {
    const ingest = vi.fn();
    const watcher = new CodexSessionWatcherService(config,
      { deliveryChannels: () => ['openclaw-qq'] } as unknown as ChannelsService,
      { ingest } as unknown as EventIngestionService, sources, database);
    const compressed = path + '.zst';
    writeFileSync(path, jsonl(meta('shared'), complete('past', 1)));
    writeFileSync(compressed, zstd(meta('shared'), complete('past', 1)));
    watcher.onModuleInit();
    try {
      const now = new Date().toISOString();
      appendFileSync(compressed, zstd({ ...complete('compressed', 2, '只读'), timestamp: now }));
      expect((await api.detail('shared', {})).items).toMatchObject([
        { turn_id: 'compressed', answer_text: '只读' }, { turn_id: 'past' },
      ]);
      const open = vi.spyOn(files, 'openSessionFile');
      await watcher.syncFile(compressed);
      expect(open).not.toHaveBeenCalled();
      expect(ingest).not.toHaveBeenCalled();
      appendFileSync(path, jsonl({ ...complete('live', 3, '新结果'), timestamp: new Date().toISOString() }));
      await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce(), { timeout: 4_000 });
      expect(ingest.mock.calls[0]![0].metadata.turn_id).toBe('live');
    } finally {
      await watcher.onModuleDestroy();
    }
  });

  it('isolates truncated and trailing data, retrying damaged snapshots only after a change', async () => {
    const frame = zstdCompressSync(jsonl(meta('repaired'), complete('t', 1)), {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    });
    const broken = join(root, 'rollout-truncated.jsonl.zst');
    writeFileSync(broken, frame.subarray(0, -1));
    writeFileSync(join(root, 'rollout-bad.jsonl.zst'), 'not a Zstandard file');
    writeFileSync(path, jsonl(meta('plain'), complete('t', 3, '原始回答')));
    writeFileSync(path + '.zst', Buffer.concat([
      zstd(meta('plain'), complete('t', 4, '无效副本')), Buffer.from('invalid tail'),
    ]));
    writeFileSync(join(root, 'rollout-good.jsonl.zst'), zstd(meta('good'), complete('t', 2, '保留')));
    const page = await list();
    expect(page).toMatchObject({ total: 2, diagnostic: expect.stringContaining('压缩'), items: [
      { thread_id: 'plain', updated_at: time(3) }, { thread_id: 'good' },
    ] });
    const open = vi.spyOn(files, 'openSessionFile');
    expect(await list()).toEqual(page);
    expect(open).not.toHaveBeenCalled();
    expect((await api.detail('plain', {})).items[0]?.answer_text).toBe('原始回答');
    expect((await api.detail('good', {})).items[0]?.answer_text).toBe('保留');
    writeFileSync(broken, frame);
    expect((await list()).items.map(row => row.thread_id)).toEqual(['plain', 'good', 'repaired']);
    expect(database.listDeliveries()).toEqual([]);
  });

  it('checks the JSONL name, directory grant and links before reading compressed files', async () => {
    const selected = join(other, 'selected.jsonl.zst');
    writeFileSync(selected, zstd(meta('allowed')));
    writeFileSync(join(other, 'other.jsonl.zst'), zstd(meta('wrong-name')));
    mkdirSync(join(other, 'nested'));
    writeFileSync(join(other, 'nested', 'selected.jsonl.zst'), zstd(meta('nested')));
    mkdirSync(archive);
    const outside = join(archive, 'selected.jsonl.zst');
    writeFileSync(outside, zstd(meta('private')));
    const rootId = sources.catalog().roots.find(r => r.path === other)!.id;
    const rule = { ...sources.get('codex')!.rule, root: other, pattern: 'selected.jsonl' };
    sources.save({ id: 'codex', revision: 0, enabled: false, rootId, rule });
    expect((await list()).items.map(row => row.thread_id)).toEqual(['allowed']);
    rmSync(selected);
    linkSync(outside, selected);
    expect((await list()).items).toEqual([]);
    if (process.platform !== 'win32') {
      rmSync(selected);
      symlinkSync(outside, selected);
      expect((await list()).items).toEqual([]);
    }
    await expect(api.detail('private', {})).rejects.toThrow(NotFoundException);
  });

  it('follows moves between live and archive, deduplicating overlapping turns while preserving both answers', async () => {
    const first = jsonl(meta('move'), prompt('原始问题'), complete('first', 1, '原始回答'));
    writeFileSync(path, first);
    expect(await list()).toMatchObject({ total: 1, diagnostic: '' });
    mkdirSync(archive);
    const moved = join(archive, 'rollout.jsonl');
    renameSync(path, moved);
    expect((await api.detail('move', {})).items[0]?.answer_text).toBe('原始回答');
    writeFileSync(path, jsonl(meta('move'), complete('first', 1, ''), prompt('新问题'), complete('second', 2, '新回答')));
    expect(await list()).toMatchObject({ total: 1, items: [{ thread_id: 'move', task_count: 2 }] });
    expect((await api.detail('move', {})).items).toMatchObject([
      { turn_id: 'second', answer_text: '新回答' }, { turn_id: 'first', answer_text: '原始回答' },
    ]);
    expect(readFileSync(moved, 'utf8')).toBe(first);
    renameSync(path, join(other, 'removed.jsonl'));
    renameSync(moved, path);
    expect(await list()).toMatchObject({ total: 1, items: [{ task_count: 1 }] });
    expect((await api.detail('move', {})).items[0]?.answer_text).toBe('原始回答');
    expect(database.listEvents()).toEqual([]);
    expect(database.listDeliveries()).toEqual([]);
  });

  it('never expands a nonstandard sessions override or a custom grant to a sibling archive', async () => {
    const custom = join(other, 'sessions');
    const customArchive = join(other, 'archived_sessions');
    for (const dir of [archive, custom, customArchive]) mkdirSync(dir);
    writeFileSync(join(custom, 'allowed.jsonl'), jsonl(meta('selected')));
    writeFileSync(join(archive, 'standard.jsonl'), jsonl(meta('standard-archive')));
    writeFileSync(join(customArchive, 'private.jsonl'), jsonl(meta('private')));
    stop();
    vi.stubEnv('AIMONITOR_CODEX_SESSIONS_PATH', custom);
    config = new AppConfigService();
    start();
    expect(config.codexArchivedSessionsPath).toBeUndefined();
    const open = vi.spyOn(files, 'openSessionFile');
    expect((await list()).items.map(row => row.thread_id)).toEqual(['selected']);
    await expect(api.detail('private', {})).rejects.toThrow(NotFoundException);
    stop();
    vi.stubEnv('AIMONITOR_CODEX_SESSIONS_PATH', '');
    vi.stubEnv('AIMONITOR_SESSION_ROOTS', JSON.stringify([custom]));
    config = new AppConfigService();
    start();
    const rootId = sources.catalog().roots.find(r => r.path === custom)!.id;
    const rule = { ...sources.get('codex')!.rule, root: custom };
    sources.save({ id: 'codex', revision: 0, enabled: true, rootId, rule });
    expect((await list()).items.map(row => row.thread_id)).toEqual(['selected']);
    await expect(api.detail('standard-archive', {})).rejects.toThrow(NotFoundException);
    expect(open.mock.calls.every(([base]) => base === custom)).toBe(true);
  });

  it('rejects links inside the archive and discards its cached rows when replaced by a directory link', async () => {
    mkdirSync(archive);
    writeFileSync(path, jsonl(meta('active')));
    writeFileSync(join(archive, 'archived.jsonl'), jsonl(meta('archived'), complete('t', 1)));
    const outside = join(other, 'private.jsonl');
    writeFileSync(outside, jsonl(meta('private')));
    symlinkSync(other, join(archive, 'linked'), 'junction');
    if (process.platform !== 'win32') symlinkSync(outside, join(archive, 'linked.jsonl'));
    expect((await list()).items.map(row => row.thread_id)).toEqual(['archived', 'active']);
    renameSync(archive, join(temp, 'previous-archive'));
    symlinkSync(other, archive, 'junction');
    expect((await list()).items.map(row => row.thread_id)).toEqual(['active']);
    await expect(api.detail('archived', {})).rejects.toThrow(NotFoundException);
    await expect(api.detail('private', {})).rejects.toThrow(NotFoundException);
  });

  it('deduplicates files and turns, reuses only a matching real event ID and leaves the outbox untouched', async () => {
    const rows = jsonl(meta('thread'), prompt('第一条'), complete('one', 1, '旧回答'));
    writeFileSync(path, rows);
    writeFileSync(join(root, 'copy.jsonl'), rows + jsonl(prompt('第二条'), complete('two', 2, '真实结果')));
    const [id] = database.insertEvent(normalizeEvent({
      client: 'codex-cli', source: 'codex-notify', kind: 'agent-turn-complete', status: 'completed',
      event_id: 'thread:two:completed', metadata: { thread_id: 'thread', turn_id: 'two' },
    }), ['openclaw-qq']);
    database.insertEvent(parser.parseCodexSessionLine(complete('one', 1), 'thread', '', false, '', 'codex-desktop').event!, []);
    const deliveries = database.listDeliveries();
    const events = database.listEvents();
    const page = await list({ q: '第一条' });
    expect(page.items).toEqual([expect.objectContaining({ task_count: 2, task_summary: '第二条' })]);
    const detail = await api.detail('thread', { limit: '1' });
    expect(detail).toMatchObject({ total: 2, has_more: true, items: [{ event_id: id, answer_text: '真实结果' }] });
    expect(JSON.stringify(detail)).not.toMatch(/旧回答|reply_token|source_event_id|metadata|rollout/);
    const old = await api.detail('thread', { limit: '1', offset: '1' });
    expect(old.items[0]).toMatchObject({ event_id: null, turn_id: 'one', answer_text: '旧回答' });
    expect(database.listDeliveries()).toEqual(deliveries);
    expect(database.listEvents()).toEqual(events);
  });

  it('merges complementary copies without confusing the location of the original answer', async () => {
    writeFileSync(path, jsonl(meta('thread'), prompt('缺少回答的副本'), complete('one', 4, '')));
    writeFileSync(join(root, 'other.jsonl'), jsonl(
      meta('thread'),
      { type: 'response_item', payload: {
        type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '原始回答' }],
      } },
      complete('one', 2, ''),
    ));
    expect((await api.detail('thread', {})).items).toEqual([
      expect.objectContaining({ task_summary: '缺少回答的副本', answer_text: '原始回答', created_at: time(4) }),
    ]);
  });

  it('resumes split UTF-8 records and refreshes running, replaced, deleted and new sessions without reparsing old turns', async () => {
    const records = Array.from({ length: 120 }, (_, i) => complete('past-' + i, i + 1));
    const partial = Buffer.from(jsonl(complete('next', 130, '追加结果')));
    const cut = partial.indexOf('追加') + 1;
    writeFileSync(path, jsonl(meta('old'), ...records, event('task_started', 'next', {}, 125), prompt('继续')));
    appendFileSync(path, partial.subarray(0, cut));
    expect((await list()).items[0]).toMatchObject({ task_count: 121, latest_status: 'running' });
    const apply = vi.spyOn(parser, 'applyCodexSessionLine');
    await list();
    expect(apply).not.toHaveBeenCalled();
    appendFileSync(path, partial.subarray(cut));
    expect((await api.detail('old', { limit: '1' })).items[0]).toMatchObject({
      turn_id: 'next', status: 'completed', task_summary: '继续', answer_text: '追加结果',
    });
    expect(apply).toHaveBeenCalledTimes(2); // one new terminal and the selected answer
    expect((await api.detail('old', { offset: '120' })).items[0]?.turn_id).toBe('past-0');
    writeFileSync(path, jsonl(meta('new'), complete('newer', 2)).trimEnd());
    writeFileSync(join(root, 'second.jsonl'), jsonl(meta('second')));
    expect((await list()).items.map(row => row.thread_id)).toEqual(['new', 'second']);
    writeFileSync(path, jsonl(meta('alt'), complete('other', 2)).trimEnd());
    expect((await list()).items[0]?.thread_id).toBe('alt');
    renameSync(path, join(other, 'removed.jsonl'));
    expect((await list()).total).toBe(1);
    await expect(api.detail('alt', {})).rejects.toThrow(NotFoundException);
  });

  it('honors fork ownership, public final messages, internal turn filtering and credential redaction', async () => {
    writeFileSync(join(root, 'agent.jsonl'), jsonl(meta('agent', { source: { subagent: 'spawn' } }), complete('x', 1)));
    writeFileSync(path, jsonl(
      meta('fork', { forked_from_id: 'parent', source: 'vscode' }),
      meta('parent'), prompt('copied'), complete('copied', 1),
      event('task_started', 'internal', { started_at: time(1) }),
      prompt('<subagent_notification>hidden</subagent_notification>'), complete('internal', 2, 'receipt'),
      event('task_started', 'owned', { started_at: time(3) }),
      prompt('<environment_context>hidden</environment_context>\n问题 token=abc'),
      event('agent_message', 'owned', { phase: 'commentary', message: 'work in progress' }),
      event('item_completed', 'owned', {
        thread_id: 'fork', item: { type: 'AgentMessage', content: [{ type: 'Text', text: '结果 password=abc' }] },
      }),
      complete('owned', 4, ''),
      event('task_started', 'fail', { started_at: time(5) }),
      event('task_complete', 'fail', { error: { message: 'failure token=abc' } }, 6),
      event('turn_started', 'aborted', { started_at: time(7) }), event('turn_aborted', 'aborted', {}, 8),
    ));
    expect((await list()).items).toEqual([expect.objectContaining({ thread_id: 'fork', task_count: 3 })]);
    const detail = await api.detail('fork', {});
    expect(detail.items).toMatchObject([
      { status: 'interrupted', answer_text: '' },
      { status: 'failed', failure_message: 'failure token=<redacted>' },
      { status: 'completed', task_summary: '问题 token=<redacted>', answer_text: '结果 password=<redacted>' },
    ]);
    expect(JSON.stringify(detail)).not.toMatch(/copied|receipt|hidden|work in progress|abc/);
  });

  it.each(['jsonl', 'jsonl.zst'])('skips malformed or oversized rows and reads multi-chunk answers in %s', async format => {
    const answer = 'b'.repeat(300_000) + '→结果';
    const rows = jsonl(meta('large')) + '{broken\n' + 'x'.repeat(8 * 1024 * 1024 + 32) + '\n'
      + jsonl(prompt('问题'), event('agent_message', 'x', { message: answer }), complete('x', 9, ''));
    writeFileSync(join(root, 'rollout.' + format), format === 'jsonl' ? rows : zstdCompressSync(rows));
    expect((await list()).diagnostic).toContain('8 MiB');
    const detail = await api.detail('large', {});
    expect(detail.items[0]?.answer_text).toBe(answer.slice(-24_000));
  });

  it('limits reads to the exact approved root and pattern even when paused or restored without the grant', async () => {
    const selected = join(other, 'selected.jsonl');
    writeFileSync(path, jsonl(meta('default')));
    writeFileSync(selected, jsonl(meta('allowed')));
    writeFileSync(join(other, 'other.jsonl'), jsonl(meta('wrong-pattern')));
    const dir = join(other, 'nested');
    mkdirSync(dir);
    writeFileSync(join(dir, 'selected.jsonl'), jsonl(meta('not-recursive')));
    const rootId = sources.catalog().roots.find(r => r.path === other)!.id;
    const rule = { ...sources.get('codex')!.rule, root: other, pattern: 'selected.jsonl' };
    sources.save({ id: 'codex', revision: 0, enabled: false, rootId, rule });
    expect((await list()).items.map(row => row.thread_id)).toEqual(['allowed']);
    stop();
    config = { ...config, sessionRoots: '[]' } as AppConfigService;
    start();
    const open = vi.spyOn(files, 'openSessionFile');
    expect(await list()).toMatchObject({ total: 0, diagnostic: expect.stringContaining('授权') });
    await expect(api.detail('allowed', {})).rejects.toThrow(NotFoundException);
    expect(open).not.toHaveBeenCalled();
  });

  it('skips links, detects replacement of the root, and rejects supplied paths and invalid pagination', async () => {
    const outside = join(other, 'outside.jsonl');
    writeFileSync(outside, jsonl(meta('outside')));
    linkSync(outside, path);
    symlinkSync(other, join(root, 'linked'), 'junction');
    if (process.platform !== 'win32') symlinkSync(outside, join(root, 'shortcut.jsonl'));
    expect((await list()).items).toEqual([]);
    renameSync(root, join(temp, 'previous'));
    symlinkSync(other, root, 'junction');
    expect(await list()).toMatchObject({ total: 0, diagnostic: expect.stringContaining('不可用') });
    for (const input of [
      { root: other }, { offset: '-1' }, { limit: '101' }, { limit: '1.2' }, { q: 'x'.repeat(201) }, { q: ['a', 'b'] },
    ]) expect(() => api.list(input)).toThrow(BadRequestException);
    expect(() => api.detail('../outside', {})).toThrow(BadRequestException);
  });

  it('coalesces concurrent cold scans and reports progress until the first pass completes', async () => {
    writeFileSync(path, jsonl(meta('slow'), complete('one', 1)));
    const open = files.openSessionFile;
    let resume: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const read = vi.spyOn(files, 'openSessionFile').mockImplementationOnce(async (...args) => {
      await gate;
      return open(...args);
    });
    const results = await Promise.all([api.list({}), api.list({ q: 'slow' })]);
    resume!();
    expect(results.map(page => page.indexing)).toEqual([true, true]);
    expect(await list()).toMatchObject({ total: 1, indexing: false });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(['jsonl', 'jsonl.zst'])('rejects %s reads if the grant changes while opening the file', async format => {
    const previous = meta('previous');
    writeFileSync(join(root, 'rollout.' + format), format === 'jsonl' ? jsonl(previous) : zstd(previous));
    writeFileSync(join(other, 'live.jsonl'), jsonl(meta('current')));
    const open = files.openSessionFile;
    vi.spyOn(files, 'openSessionFile').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const rootId = sources.catalog().roots.find(r => r.path === other)!.id;
      const rule = { ...sources.get('codex')!.rule, root: other };
      sources.save({ id: 'codex', revision: 0, enabled: true, rootId, rule });
      return handle;
    });
    await expect(api.list({})).rejects.toThrow(ConflictException);
    expect((await list()).items.map(row => row.thread_id)).toEqual(['current']);
  });
});
