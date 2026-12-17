import {
  appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DatabaseService } from '../src/database/database.service';
import { ExtensionsService } from '../src/extensions/extensions.service';
import type { ChannelsService } from '../src/channels/channels.service';
import type { AppConfigService } from '../src/config/app-config.service';
import type { EventIngestionService } from '../src/events/event-ingestion.service';
import { ClaudeDesktopTranscriptWatcherService } from '../src/events/claude-desktop-audit-watcher.service';
import { CodexSessionWatcherService } from '../src/events/codex-session-watcher.service';
import { QoderSessionWatcherService } from '../src/events/qoder-session-watcher.service';
import { SessionSourcesService } from '../src/session-sources/session-sources.service';
import type { BuiltinPreset, SessionRule } from '../src/session-sources/session-source.types';
import * as files from '../src/session-sources/safe-file';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

const lines = (...events: unknown[]) => events.map(item => JSON.stringify(item) + '\n').join('');
const meta = { type: 'session_meta', payload: { id: 'branch', session_id: 'root', source: 'cli' } };
const event = (payload: object) => ({ timestamp: new Date().toISOString(), type: 'event_msg', payload });
const done = (turn_id: string, extra = {}) => event({ type: 'task_complete', turn_id, ...extra });
const assistant = (id: string, entrypoint: string, finished = true) => ({
  type: 'assistant', sessionId: 'session', entrypoint, finished,
  message: { id, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: id }] },
});

function fixture(id: BuiltinPreset = 'codex', legacy = false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'source-watchers-')));
  const root = join(base, 'default');
  const folder = join(base, 'configured');
  mkdirSync(root);
  mkdirSync(folder);
  const config = {
    dbPath: join(base, 'monitor.db'), dataRoot: base, codexSessionsPath: root,
    claudeDesktopTranscriptsPath: join(base, 'claude'), qoderSessionsPath: join(base, 'qoder'),
    qoderLogsPath: join(base, 'logs'), sessionRoots: JSON.stringify([folder]),
  } as AppConfigService;
  if (legacy) writeFileSync(config.dbPath, '');
  const sources = new SessionSourcesService(config);
  const ingest = vi.fn();
  const channels = { deliveryChannels: () => ['openclaw-qq'] } as unknown as ChannelsService;
  const ingestion = { ingest } as unknown as EventIngestionService;
  const Watcher = {
    codex: CodexSessionWatcherService,
    'claude-desktop': ClaudeDesktopTranscriptWatcherService,
    'qoder-cli': QoderSessionWatcherService,
  }[id];
  const watcher = new Watcher(config, channels, ingestion, sources);
  const configure = (rule: Partial<SessionRule>, enabled = true, notify = false) => {
    const current = sources.get(id)!;
    const rootId = sources.catalog().roots.find(entry => entry.path === folder)!.id;
    return sources.save({
      id, revision: current.revision, rootId, rule: { ...current.rule, root: folder, ...rule }, enabled, notify,
    });
  };
  cleanup.push(async () => {
    await watcher.onModuleDestroy();
    rmSync(base, { recursive: true, force: true });
  });
  // Observe a real registered file before testing edits. An empty initial
  // directory provides no public signal that the first enumeration has run.
  const startCodex = async (path: string, turn: string) => {
    writeFileSync(path, lines(meta));
    watcher.onModuleInit();
    await vi.waitFor(() => {
      expect(sources.catalog().sources.find(s => s.id === 'codex')?.files).toBe(1);
    }, { timeout: 4_000 });
    appendFileSync(path, lines(done(turn)));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce(), { timeout: 4_000 });
  };
  return { sources, root, folder, ingest, configure, watcher, config, channels, ingestion, startCodex };
}

describe('Built-in session rules', () => {
  it('switches the Codex root and pattern without replaying history, preserves failures and respects local-only mode', async () => {
    const { sources, root, folder, ingest, configure, watcher } = fixture();
    const path = join(folder, 'rollout-live.jsonl');
    writeFileSync(path, lines(meta, done('old', { final: true })));
    watcher.onModuleInit();
    configure({ pattern: 'rollout-*.jsonl', completion: { field: 'payload.final', equals: true } });
    writeFileSync(join(root, 'old-root.jsonl'), lines(meta, done('old-root', { final: true })));
    writeFileSync(join(folder, 'other.jsonl'), lines(meta, done('other', { final: true })));
    appendFileSync(path, lines(
      done('string', { final: 'true' }), event({ type: 'agent_message', final: true }),
      done('ok', { final: true }), done('failed', { error: { message: 'test' } }),
      event({ type: 'turn_aborted', turn_id: 'aborted' }),
    ));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(3), { timeout: 4_000 });
    expect(ingest.mock.calls.map(([e]) => e.source_event_id)).toEqual([
      'branch:ok:completed', 'branch:failed:failed', 'branch:aborted:interrupted',
    ]);
    expect(ingest.mock.calls.every(([, channels]) => channels.length === 0)).toBe(true);
    expect(sources.catalog().sources.find(s => s.id === 'codex')).toMatchObject({
      files: 1, lastReadAt: expect.any(String), lastMatchAt: expect.any(String),
    });

    configure({}, false);
    appendFileSync(path, lines(done('disabled', { final: true })));
    configure({ completion: { field: 'payload.type', equals: 'task_complete' } }, true, true);
    appendFileSync(path, lines(event({ type: 'turn_complete', turn_id: 'enabled' })));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(4), { timeout: 4_000 });
    expect(ingest).toHaveBeenLastCalledWith(expect.objectContaining({
      source_event_id: 'branch:enabled:completed',
    }), ['openclaw-qq']);
  });

  it('observes an immediate first Codex write despite a slightly older filesystem timestamp', async () => {
    const { root, watcher, ingest, sources } = fixture();
    const path = join(root, 'rollout-on-start.jsonl');
    const baseline = sources.get('codex')!.baselineAt!;
    watcher.onModuleInit();
    writeFileSync(path, lines(
      meta, { ...done('history'), timestamp: new Date(baseline - 60_000).toISOString() }, done('live'),
    ));
    // Some filesystems round file times down. Keep the event time authoritative.
    const rounded = new Date(baseline - 5);
    utimesSync(path, rounded, rounded);
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce(), { timeout: 4_000 });
    expect(ingest.mock.calls[0]![0].metadata.turn_id).toBe('live');
  });

  it('discards a Codex read already in flight when the source changes', async () => {
    const { root, folder, watcher, configure, ingest } = fixture();
    const old = join(root, 'old.jsonl');
    const current = join(folder, 'current.jsonl');
    writeFileSync(old, lines(meta));
    writeFileSync(current, lines(meta, done('offline')));
    watcher.onModuleInit();
    const original = files.openSessionFile;
    const open = vi.spyOn(files, 'openSessionFile').mockImplementationOnce(async (...args) => {
      const handle = await original(...args);
      configure({}, true, true);
      appendFileSync(current, lines(done('after')));
      return handle;
    });
    try {
      appendFileSync(old, lines(done('superseded')));
      await vi.waitFor(() => expect(ingest).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ source_event_id: 'branch:after:completed' }), ['openclaw-qq'],
      ), { timeout: 4_000 });
    } finally {
      open.mockRestore();
    }
  });

  it('discovers new Codex date directories, files created in one burst, and later appends', async () => {
    const { root, ingest, startCodex } = fixture();
    await startCodex(join(root, 'rollout-ready.jsonl'), 'ready');

    const day = join(root, '2026', '12', '16');
    mkdirSync(day, { recursive: true });
    const first = join(day, 'rollout-first.jsonl');
    writeFileSync(first, lines(meta, done('first')));
    writeFileSync(join(day, 'rollout-second.jsonl'), lines(meta, done('second')));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(3), { timeout: 4_000 });
    appendFileSync(first, lines(done('resumed')));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(4), { timeout: 4_000 });
    expect(ingest.mock.calls.map(([e]) => e.metadata.turn_id).sort()).toEqual(['first', 'ready', 'resumed', 'second']);
  }, 14_000);

  it('follows an equal-size atomic Codex file replacement and its subsequent updates', async () => {
    const { root, ingest, startCodex } = fixture();
    const path = join(root, 'rollout.jsonl');
    await startCodex(path, 'first');

    const temp = join(root, 'rollout.jsonl.tmp');
    const replacement = { ...meta, payload: { ...meta.payload, id: 'second' } };
    writeFileSync(temp, lines(replacement, done('other')));
    renameSync(temp, path);
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    appendFileSync(path, lines(done('after')));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(3), { timeout: 4_000 });
    expect(ingest.mock.calls.map(([e]) => e.source_event_id)).toEqual([
      'branch:first:completed', 'second:other:completed', 'second:after:completed',
    ]);
  }, 14_000);

  it('ignores the old Codex root even if it is linked into a newly selected root', async () => {
    const { root, folder, startCodex, ingest, configure } = fixture();
    const old = join(root, 'rollout-old.jsonl');
    await startCodex(old, 'before');

    symlinkSync(root, join(folder, '2026'), 'junction');
    configure({ pattern: '**/rollout-*.jsonl' });
    appendFileSync(old, lines(done('old-root')));
    writeFileSync(join(root, 'rollout-hidden.jsonl'), lines(meta, done('via-link')));
    const active = join(folder, 'rollout-active.jsonl');
    writeFileSync(active, lines(meta, done('active')));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    appendFileSync(old, lines(done('old-root-later')));
    appendFileSync(active, lines(done('active-later')));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(3), { timeout: 4_000 });
    expect(ingest.mock.calls.map(([e]) => e.metadata.turn_id)).toEqual(['before', 'active', 'active-later']);
  }, 14_000);

  it('rejects a symlink replacing a watched date directory and recovers when the directory is recreated', async () => {
    const { root, folder, startCodex, ingest, config } = fixture();
    // A delayed unlink can cause an OS backend to replay the replacement.
    // Verify the stored events and outbox, including the deduplication boundary.
    const db = new DatabaseService({ ...config, dbPath: ':memory:' } as AppConfigService, new ExtensionsService());
    cleanup.push(async () => db.onModuleDestroy());
    ingest.mockImplementation((event, channels) => db.insertEvent(event, channels));
    const identities = () => db.listEvents().reverse().map(event => event.source_event_id);
    const day = join(root, '2026', '12', '17');
    const path = join(day, 'rollout.jsonl');
    mkdirSync(day, { recursive: true });
    await startCodex(path, 'original');

    rmSync(day, { recursive: true, maxRetries: 5 });
    symlinkSync(folder, day, 'junction');
    writeFileSync(join(folder, 'rollout.jsonl'), lines(meta, done('outside')));
    writeFileSync(join(root, 'rollout-control.jsonl'), lines(meta, done('control')));
    await vi.waitFor(() => expect(identities()).toHaveLength(2), { timeout: 4_000 });
    expect(identities()[1]).toBe('branch:control:completed');

    rmSync(day, { recursive: true, maxRetries: 5 });
    mkdirSync(day);
    const recreated = { ...meta, payload: { ...meta.payload, id: 'recreated' } };
    writeFileSync(path, lines(recreated, done('restored')));
    await vi.waitFor(() => expect(identities()).toHaveLength(3), { timeout: 4_000 });
    appendFileSync(path, lines(done('resume')));
    await vi.waitFor(() => expect(identities()).toHaveLength(4), { timeout: 4_000 });
    expect(identities()).toEqual([
      'branch:original:completed', 'branch:control:completed', 'recreated:restored:completed', 'recreated:resume:completed',
    ]);
    expect(db.stats()).toMatchObject({ events: 4, pending: 4 });
  }, 18_000);

  it('reattaches after the selected Codex root is removed and recreated at the same path', async () => {
    const { root, startCodex, ingest } = fixture();
    const path = join(root, 'rollout.jsonl');
    await startCodex(path, 'original');

    rmSync(root, { recursive: true, maxRetries: 5 });
    mkdirSync(root);
    const recreated = { ...meta, payload: { ...meta.payload, id: 'new-root' } };
    writeFileSync(path, lines(recreated, done('recreated')));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    appendFileSync(path, lines(done('next')));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledTimes(3), { timeout: 5_000 });
    expect(ingest.mock.calls.map(([e]) => e.source_event_id)).toEqual([
      'branch:original:completed', 'new-root:recreated:completed', 'new-root:next:completed',
    ]);
  }, 16_000);

  it('keeps pre-install files cold and recovers the prompt on a post-install append', async () => {
    const { root, ingest, watcher, sources } = fixture();
    const path = join(root, 'cold.jsonl');
    writeFileSync(path, lines(meta, done('history'), event({ type: 'user_message', message: 'resume' })));
    utimesSync(path, new Date(0), new Date(0));
    watcher.onModuleInit();
    await vi.waitFor(() => {
      const codex = sources.catalog().sources.find(s => s.id === 'codex');
      expect(codex?.files).toBe(1);
      expect(codex?.lastReadAt).toBeUndefined();
    });
    // A native change notification can arrive after enumeration even when
    // nothing has been appended since the file was first observed.
    await (watcher as CodexSessionWatcherService).syncFile(path);
    expect(sources.catalog().sources.find(s => s.id === 'codex')?.lastReadAt).toBeUndefined();
    expect(ingest).not.toHaveBeenCalled();
    appendFileSync(path, lines(done('new')));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce(), { timeout: 4_000 });
    expect(ingest).toHaveBeenCalledWith(expect.objectContaining({
      source_event_id: 'branch:new:completed', message: '提问：resume',
    }), ['openclaw-qq']);
  });

  it('ignores the old rule timestamp and skips offline turns after each restart', async () => {
    const { config, folder, configure, channels, ingestion, ingest } = fixture();
    const path = join(folder, 'session.jsonl');
    const history = { ...done('before'), timestamp: new Date(Date.now() - 60_000).toISOString() };
    writeFileSync(path, lines(meta, history, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'undated' } }));
    configure({}, true, true);
    appendFileSync(path, lines(done('offline')));
    const restored = new SessionSourcesService(config);
    const restarted = new CodexSessionWatcherService(config, channels, ingestion, restored);
    restarted.onModuleInit();
    try {
      appendFileSync(path, lines(done('online')));
      await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce(), { timeout: 4_000 });
      expect(ingest).toHaveBeenCalledWith(expect.objectContaining({
        source_event_id: 'branch:online:completed',
      }), ['openclaw-qq']);
    } finally {
      await restarted.onModuleDestroy();
    }
  });

  it('keeps legacy installs with no saved install time free of offline deliveries', async () => {
    const { root, sources, watcher, ingest } = fixture('codex', true);
    const path = join(root, 'legacy.jsonl');
    expect(sources.legacyAutoStart).toBe(true);
    expect(sources.get('codex')!.baselineAt).toBeUndefined();
    writeFileSync(path, lines(meta, done('offline'), done('failed', { error: { message: 'offline' } })));
    watcher.onModuleInit();
    appendFileSync(path, lines(done('online')));
    await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce(), { timeout: 4_000 });
    expect(ingest).toHaveBeenCalledWith(expect.objectContaining({
      source_event_id: 'branch:online:completed',
    }), ['openclaw-qq']);
  });

  it('resets the in-memory owner after a same-inode rewrite with an identical suffix', async () => {
    const { root, watcher, ingest } = fixture();
    const path = join(root, 'rewrite.jsonl');
    const reader = watcher as CodexSessionWatcherService;
    const unchanged = { type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(512) } };
    writeFileSync(path, lines(meta, unchanged));
    await reader.syncFile(path);
    const replacement = { ...meta, payload: { ...meta.payload, id: 'second' } };
    writeFileSync(path, lines(replacement, unchanged, done('fresh')));
    await reader.syncFile(path);
    expect(ingest).toHaveBeenCalledWith(expect.objectContaining({
      source_event_id: 'second:fresh:completed',
    }), ['openclaw-qq']);
  });

  it('counts ignored files and directories against each reconciliation budget', async () => {
    const { root, watcher, ingest } = fixture();
    const path = join(root, 'later.jsonl');
    writeFileSync(path, lines(meta, done('later')));
    const reader = watcher as unknown as {
      readDirectory(path: string): Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
      discoverFiles(budget: number): void;
      queue: Promise<void>;
    };
    const entries = Array.from({ length: 128 }, (_, i) => ({
      name: 'ignored-' + i, isDirectory: () => i % 2 === 0, isFile: () => i % 2 !== 0,
    }));
    entries.push({ name: 'later.jsonl', isDirectory: () => false, isFile: () => true });
    vi.spyOn(reader, 'readDirectory').mockImplementation(dir => dir === root ? entries : []);
    reader.discoverFiles(128);
    await reader.queue;
    expect(ingest).not.toHaveBeenCalled();
    reader.discoverFiles(128);
    await reader.queue;
    expect(ingest).toHaveBeenCalledOnce();
  });

  it('resumes SQLite cursors only after ingest and reconstructs the next unfinished turn from disk', async () => {
    const { root, config, channels, ingestion, ingest, sources } = fixture();
    const path = join(root, 'restart.jsonl');
    const key = createHash('sha256').update(path).digest('hex');
    const open = () => new DatabaseService(config, new ExtensionsService());
    let db = open();
    try {
      const reader = new CodexSessionWatcherService(config, channels, ingestion, sources, db);
      const baseline = lines(meta, done('delivered'));
      const prompt = lines(event({ type: 'task_started', turn_id: 'next' }), event({ type: 'user_message', message: 'private prompt' }));
      writeFileSync(path, baseline);
      ingest.mockImplementationOnce(() => { throw new Error('insert failed'); });
      await expect(reader.syncFile(path)).rejects.toThrow('insert failed');
      expect(db.sessionFileCursor('codex', key)).toBeUndefined();
      await reader.syncFile(path);
      const saved = db.sessionFileCursor('codex', key);
      expect(saved?.offset).toBe(Buffer.byteLength(baseline));
      expect(JSON.stringify(saved)).not.toContain('private prompt');
      db.onModuleDestroy();
      db = open();
      ingest.mockClear();
      appendFileSync(path, lines(done('offline')) + prompt);
      const restarted = new CodexSessionWatcherService(config, channels, ingestion, sources, db);
      restarted.onModuleInit();
      try {
        appendFileSync(path, lines(done('next')));
        await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce(), { timeout: 4_000 });
        expect(ingest).toHaveBeenCalledWith(expect.objectContaining({
          source_event_id: 'branch:next:completed', message: '提问：private prompt',
        }), ['openclaw-qq']);
      } finally {
        await restarted.onModuleDestroy();
      }
      const replacement = { ...meta, payload: { ...meta.payload, id: 'second' } };
      ingest.mockClear();
      const rewritten = new CodexSessionWatcherService(config, channels, ingestion, sources, db);
      writeFileSync(path, lines(replacement, done('delivered')) + prompt + lines(done('next')));
      await rewritten.syncFile(path);
      expect(ingest.mock.calls.map(([e]) => e.source_event_id)).toEqual([
        'second:delivered:completed', 'second:next:completed',
      ]);
    } finally {
      db.onModuleDestroy();
    }
  });

  it('shares the paginated Codex parser and checks ownership before accepting visible text', async () => {
    const { root, ingest, watcher } = fixture();
    const path = join(root, 'paginated.jsonl');
    const item = (thread_id: string, type: string, text: string, phase?: string) => event({
      type: 'item_completed', thread_id, turn_id: 'turn',
      item: { type, phase, content: [{ type: type === 'AgentMessage' ? 'Text' : 'text', text }] },
    });
    writeFileSync(path, lines(
      meta, event({ type: 'turn_started', turn_id: 'turn' }),
      item('branch', 'UserMessage', 'prompt'), item('root', 'UserMessage', 'foreign'),
      item('branch', 'AgentMessage', 'answer', 'final_answer'),
      item('branch', 'AgentMessage', 'hidden', 'commentary'),
      event({ type: 'turn_complete', turn_id: 'turn' }),
    ));
    await (watcher as CodexSessionWatcherService).syncFile(path);
    expect(ingest).toHaveBeenCalledWith(expect.objectContaining({
      source_event_id: 'branch:turn:completed', message: '提问：prompt',
    }), ['openclaw-qq'], 'answer');
  });

  it('handles both sides of a huge tool record and resumes from an unfinished oversized line', async () => {
    const { root, ingest, watcher } = fixture();
    const path = join(root, 'long.jsonl');
    writeFileSync(path, lines(meta, done('first')) + '{"type":"response_item","payload":{"type":"function_call_output","output":"');
    const chunk = 'x'.repeat(1024 * 1024);
    for (let i = 0; i < 34; i++) appendFileSync(path, chunk);
    const reader = watcher as CodexSessionWatcherService;
    await reader.syncFile(path);
    appendFileSync(path, '"}}\n' + lines(done('last')));
    await reader.syncFile(path);
    expect(ingest.mock.calls.map(([e]) => e.metadata.turn_id)).toEqual(['first', 'last']);
  });

  it.each([['claude-desktop', 'claude-desktop-3p'], ['qoder-cli', 'cli']] as const)(
    'narrows %s without accepting a non-terminal or old message', async (id, entrypoint) => {
      const { folder, configure, ingest, watcher } = fixture(id);
      const path = join(folder, 'run.jsonl');
      writeFileSync(path, lines(assistant('old', entrypoint)));
      watcher.onModuleInit();
      configure({ pattern: 'run.jsonl', completion: { field: 'finished', equals: true } });
      const intermediate = assistant('nonterminal', entrypoint);
      intermediate.message.stop_reason = 'tool_use';
      appendFileSync(path, lines(intermediate, assistant('skipped', entrypoint, false), assistant('ok', entrypoint)));
      await vi.waitFor(() => expect(ingest).toHaveBeenCalledOnce(), { timeout: 4_000 });
      expect(ingest).toHaveBeenCalledWith(expect.objectContaining({ client: id }), [], 'ok');
    },
  );

  it('rejects a directory symlink escape and an open descriptor whose path is now a different file', async () => {
    const { root, folder } = fixture();
    const target = join(folder, 'outside.jsonl');
    writeFileSync(target, 'outside');
    symlinkSync(folder, join(root, 'redirect'), 'junction');
    await expect(files.openSessionFile(root, join(root, 'redirect', 'outside.jsonl'))).rejects.toThrow();
    await expect(files.openSessionFile(root, target)).rejects.toThrow();
    const local = join(root, 'inside.jsonl');
    writeFileSync(local, 'local');
    const file = await files.openSessionFile(root, local);
    try {
      const replaced = join(root, 'replaced.jsonl');
      writeFileSync(replaced, 'other');
      await expect(files.verifySessionFile(root, replaced, file)).rejects.toThrow();
    } finally {
      await file.close();
    }
  });
});
