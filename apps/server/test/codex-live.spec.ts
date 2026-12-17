import { appendFileSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelsService } from '../src/channels/channels.service';
import type { AppConfigService } from '../src/config/app-config.service';
import { DatabaseService } from '../src/database/database.service';
import { codexUserText, isCodexInternalMessage } from '../src/events/codex-message';
import { applyCodexSessionLine, emptyFileState } from '../src/events/codex-session-parser';
import { CodexSessionWatcherService } from '../src/events/codex-session-watcher.service';
import type { EventIngestionService } from '../src/events/event-ingestion.service';
import { ExtensionsService } from '../src/extensions/extensions.service';

const meta = { type: 'session_meta', payload: { thread_id: 'main', source: 'vscode' } };
const record = (payload: object, timestamp = new Date().toISOString()) => ({ type: 'event_msg', timestamp, payload });
const started = (turn_id: string) => record({ type: 'task_started', turn_id });
const done = (turn_id: string, last_agent_message?: string) => record({ type: 'task_complete', turn_id, last_agent_message });
const message = (role: string, ...texts: string[]) => ({
  type: 'response_item', timestamp: new Date().toISOString(),
  payload: { type: 'message', role, content: texts.map(text => ({ type: 'input_text', text })) },
});
const receipt = '<subagent_notification>\n{"agent_id":"child","status":{"completed":"private"}}\n</subagent_notification>';
const lines = (...rows: object[]) => rows.map(row => JSON.stringify(row) + '\n').join('');
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function fixture(desktopStartedAt?: number) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'codex-live-')));
  const path = join(root, 'rollout.jsonl');
  const config = { desktopStartedAt, codexSessionsPath: root, dbPath: ':memory:' } as AppConfigService;
  const db = new DatabaseService(config, new ExtensionsService());
  const channels = { deliveryChannels: () => ['openclaw-qq'] } as unknown as ChannelsService;
  const suppress = vi.fn();
  const ingest = vi.fn((event, recipients) => db.insertEvent(event, recipients));
  const watcher = new CodexSessionWatcherService(config, channels,
    { ingest, suppressProvisionalFailures: suppress } as unknown as EventIngestionService, undefined, db);
  cleanup.push(async () => {
    await watcher.onModuleDestroy();
    db.onModuleDestroy();
    rmSync(root, { recursive: true, force: true });
  });
  return { path, watcher, db, suppress, ingest };
}

describe('Codex runtime messages', () => {
  it.each([
    receipt,
    '提问：<subagent_notification>{"agent_id": "child","status": ...',
    '<codex_delegation>private</codex_delegation>',
    '## My request for Codex:\n' + receipt,
    '<environment_context>private</environment_context> <user_instructions>private</user_instructions>',
    '# AGENTS.md instructions for /private\n\n<INSTRUCTIONS>private</INSTRUCTIONS>',
    'Message Type: FINAL_ANSWER\nTask name: /root/sub\nSender: /root\nPayload: private',
    'The following is the Codex agent history whose request action you are assessing. private',
  ])('identifies injected text in live records and stored summaries (%#)', text => {
    expect(isCodexInternalMessage(text)).toBe(true);
  });

  it('keeps real requests that quote control tags or share a node with runtime context', () => {
    const question = '为什么 <subagent_notification> 会出现在提问中？';
    expect(codexUserText(question)).toBe(question);
    expect(isCodexInternalMessage(question)).toBe(false);
    expect(isCodexInternalMessage('<subagent_notification> 是什么？')).toBe(false);
    expect(codexUserText('<environment_context>private</environment_context>\n' + question + '\n' + receipt)).toBe(question);
    expect(codexUserText('# Context from my IDE setup:\n\nprivate\n## My request for Codex:\n' + question)).toBe(question);
  });

  it('does not replace a real edited question or its answer with agent mail', () => {
    const state = emptyFileState('', 0);
    const parse = (row: Record<string, unknown>) => applyCodexSessionLine(row, state);
    parse(meta);
    const start = started('human');
    parse(start);
    parse(message('developer', 'private'));
    parse(message('user', 'old question'));
    parse(message('user', '<environment_context>private</environment_context>', 'edited question', receipt));
    parse({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'public' }] },
    });
    parse(message('user', receipt));
    parse(record({ type: 'user_message', message: receipt }));
    parse(record({ type: 'agent_message', message: receipt }));
    expect(state.internalTurn).toBe(false);
    const result = parse(done('human', receipt));
    expect(result.answerSource).toBe('public');
    expect(result.event?.metadata).toMatchObject({
      task_summary: 'edited question', timing: { started_at: start.timestamp },
    });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('ignores mail-only, synthetic and control turns in all public message shapes', async () => {
    const { path, watcher, db, ingest } = fixture();
    writeFileSync(path, lines(meta));
    watcher.onModuleInit();
    const rows = [
      message('system', 'private'), message('developer', 'private'), message('tool', 'private'),
      message('user', receipt), message('user', '<codex_delegation>private</codex_delegation>'),
      record({ type: 'user_message', message: receipt }),
      record({ type: 'user_message', message: 'private', is_injected: true }),
      record({ type: 'user_message', message: 'private', role: 'tool' }),
      record({ type: 'user_message', message: 'private', source: { subagent: {} } }),
      record({ type: 'item_completed', thread_id: 'main', turn_id: 'control-9',
        item: { type: 'UserMessage', content: [{ type: 'text', text: receipt }] } }),
    ];
    rows.forEach((row, i) => {
      const turn_id = 'control-' + i;
      appendFileSync(path, lines(started(turn_id), row,
        i % 2 ? done(turn_id, 'private') : record({ type: 'turn_aborted', turn_id }), done(turn_id)));
    });
    appendFileSync(path, lines(started('live'), message('user', 'real task'), done('live', 'public')));
    await vi.waitFor(() => expect(db.stats().events).toBe(1), { timeout: 4_000 });
    expect(db.stats()).toMatchObject({ events: 1, pending: 1 });
    expect(ingest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source_event_id: 'main:live:completed', message: '提问：real task',
    }), ['openclaw-qq'], 'public');
  });
});

describe('Codex live boundaries', () => {
  it('includes new results during desktop plugin startup but skips offline work in the same thread', async () => {
    const launch = Date.now() - 30_000;
    const { path, watcher, db } = fixture(launch);
    writeFileSync(path, lines(meta,
      record({ type: 'task_complete', turn_id: 'offline' }, new Date(launch - 1).toISOString()),
      record({ type: 'task_complete', turn_id: 'bootstrap' }, new Date(launch + 1000).toISOString()),
    ));
    watcher.onModuleInit();
    await vi.waitFor(() => expect(db.stats()).toMatchObject({ events: 1, pending: 1 }), { timeout: 4_000 });
    expect(db.listEvents()[0]?.source_event_id).toBe('main:bootstrap:completed');
  });

  it.each(['ahead', 'rounded'])('uses record times inside the startup snapshot when mtime is %s', async (skew) => {
    const now = Date.now();
    const launch = now - 5_000;
    const { path, watcher, db } = fixture(launch);
    writeFileSync(path, lines(meta,
      record({ type: 'task_complete', turn_id: 'boundary' }, new Date(launch).toISOString()),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'undated' } },
      record({ type: 'task_complete', turn_id: 'clock-skew' }, '2099-01-01T00:00:00Z'),
      record({ type: 'task_complete', turn_id: 'initializing' }, new Date(launch + 1000).toISOString()),
    ));
    const fileTime = new Date(skew === 'ahead' ? now + 60_000 : launch - 500);
    utimesSync(path, fileTime, fileTime);
    watcher.onModuleInit();
    await vi.waitFor(() => expect(db.stats()).toMatchObject({ events: 1, pending: 1 }), { timeout: 4_000 });
    expect(db.listEvents()[0]?.source_event_id).toBe('main:initializing:completed');
    appendFileSync(path, lines({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'appended' } }));
    await vi.waitFor(() => expect(db.stats()).toMatchObject({ events: 2, pending: 2 }), { timeout: 4_000 });
    expect(db.listEvents()[0]?.source_event_id).toBe('main:appended:completed');
  });

  it('reads a concurrent writer during startup without replaying earlier rows', async () => {
    const { watcher, path, db } = fixture();
    const stale = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(path, lines(meta, record({ type: 'task_complete', turn_id: 'offline' }, stale)));
    const reader = watcher as unknown as { readDirectory(path: string): unknown[] };
    const read = reader.readDirectory.bind(reader);
    // Simulate elapsed time between starting a large enumeration and stat.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 5_000);
    const walk = vi.spyOn(reader, 'readDirectory').mockImplementationOnce(directory => {
      const entries = read(directory);
      clock.mockRestore();
      appendFileSync(path, lines(done('during')));
      return entries;
    });
    try {
      watcher.onModuleInit();
    } finally {
      clock.mockRestore();
      walk.mockRestore();
    }
    await vi.waitFor(() => expect(db.stats()).toMatchObject({ events: 1, pending: 1 }), { timeout: 4_000 });
    expect(db.listEvents()[0]?.source_event_id).toBe('main:during:completed');
  });

  it('keeps the first live result written before the initial add even across a split JSON line', async () => {
    const { path, watcher, db, suppress } = fixture();
    const begin = '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"li';
    writeFileSync(path, lines(meta, done('offline'), started('live'), message('user', '中文提问')) + begin);
    watcher.onModuleInit();
    appendFileSync(path, 've"}}\n');
    await vi.waitFor(() => expect(db.stats()).toMatchObject({ events: 1, pending: 1 }), { timeout: 4_000 });
    expect(suppress).not.toHaveBeenCalled();
    expect(db.listEvents()[0]).toMatchObject({ message: '提问：中文提问', source_event_id: 'main:live:completed' });
  });

  it('rejects stale copies and delayed history, and deduplicates repeated live records', async () => {
    const { watcher, db, path, suppress } = fixture();
    const stale = new Date(Date.now() - 60_000).toISOString();
    watcher.onModuleInit();
    writeFileSync(path, lines(meta,
      record({ type: 'user_message', message: 'old' }, stale),
      record({ type: 'task_complete', turn_id: 'old' }, stale),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'unknown' } },
      done('new'),
    ));
    await vi.waitFor(() => expect(db.stats().events).toBe(1), { timeout: 4_000 });
    appendFileSync(path, lines(done('old'), done('new'), record({ type: 'turn_aborted', turn_id: 'offline' }, stale),
      started('latest'), message('user', 'new question'), record({ type: 'task_complete', turn_id: 'older' }, stale),
      done('latest')));
    await vi.waitFor(() => expect(db.stats()).toMatchObject({ events: 2, pending: 2 }), { timeout: 4_000 });
    expect(db.listEvents().map(row => row.source_event_id)).toEqual(['main:latest:completed', 'main:new:completed']);
    expect(db.listEvents()[0]?.message).toBe('提问：new question');
    expect(suppress).toHaveBeenCalledTimes(2);
  });
});
