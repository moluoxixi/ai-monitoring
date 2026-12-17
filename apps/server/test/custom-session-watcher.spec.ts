import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelsService } from '../src/channels/channels.service';
import type { AppConfigService } from '../src/config/app-config.service';
import { DatabaseService } from '../src/database/database.service';
import { EventIngestionService } from '../src/events/event-ingestion.service';
import { ExtensionsService } from '../src/extensions/extensions.service';
import { CustomSessionWatcherService } from '../src/session-sources/custom-session-watcher.service';
import type { SessionRule } from '../src/session-sources/session-source.types';
import { SessionSourcesService } from '../src/session-sources/session-sources.service';

const wait = (check: () => void) => vi.waitFor(check, { timeout: 4_000 });
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function setup() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'custom-session-')));
  const root = join(dir, 'sessions');
  mkdirSync(root);
  const config = {
    dataRoot: dir, dbPath: join(dir, 'monitor.db'), sessionRoots: JSON.stringify([root]),
    codexArchiveRoot: join(root, 'archived_sessions'),
    codexSessionsPath: join(dir, 'codex'), claudeDesktopTranscriptsPath: join(dir, 'claude'),
    qoderSessionsPath: join(dir, 'qoder'), answerCaptureGraceMs: 0,
  } as AppConfigService;
  const sources = new SessionSourcesService(config);
  const rootId = sources.catalog().roots.find(item => item.path === root)!.id;
  const extensions = new ExtensionsService(sources);
  const database = new DatabaseService(config, extensions);
  const ingestion = new EventIngestionService(database, config, extensions, {
    markMonitorVerified: vi.fn(), snapshot: () => ({ hasVisiblePreference: false }),
  } as never);
  const channels = { deliveryChannels: vi.fn(() => ['apprise-webhook']) } as unknown as ChannelsService;
  const watcher = new CustomSessionWatcherService(sources, database, channels, ingestion);
  const add = (rule: Partial<SessionRule> = {}, notify = false) => {
    const result = sources.save({
      rootId, enabled: true, notify,
      rule: {
        version: 1, preset: 'custom', root, name: '自定义', format: 'jsonl', pattern: '**/*.jsonl',
        completion: { field: 'done', equals: true },
        fields: { sessionId: '@first.sessionId', turnId: 'id', answer: 'answer' },
        ...rule,
      },
    });
    return result.sources.at(-1)!.id;
  };
  const saved = (id: string) => {
    const { rootId, enabled, notify, rule, revision } = sources.get(id)!;
    return { rootId, id, enabled, notify, rule, revision };
  };
  const status = (id: string) => sources.catalog().sources.find(item => item.id === id)!;
  const close = async () => {
    await watcher.onModuleDestroy();
    extensions.onModuleDestroy();
    database.onModuleDestroy();
    rmSync(dir, { recursive: true, force: true });
  };
  cleanup.push(close);
  return { dir, root, saved, sources, database, watcher, status, add, config, ingestion, channels };
}

describe('custom session file sources', () => {
  it('does not ingest the standard archive when a custom rule monitors an ancestor', async () => {
    const { root, watcher, database, add, status } = setup();
    const archive = join(root, 'archived_sessions');
    const unrelated = join(root, 'another', 'archived_sessions');
    mkdirSync(archive);
    mkdirSync(unrelated, { recursive: true });
    const archived = join(archive, 'old.jsonl');
    writeFileSync(archived, '{"sessionId":"s"}\n');
    const id = add({}, true);
    watcher.onModuleInit();
    await watcher.readyFor(id);
    appendFileSync(archived, '{"id":"archived","done":true}\n');
    writeFileSync(join(archive, 'new.jsonl'), '{"sessionId":"s"}\n{"id":"archive-new","done":true}\n');
    writeFileSync(join(unrelated, 'live.jsonl'), '{"sessionId":"s"}\n{"id":"live","done":true}\n');
    await wait(() => expect(database.stats()).toMatchObject({ events: 1, pending: 1 }));
    expect(status(id).files).toBe(1);
    expect(database.listEvents()[0]?.metadata.turn_id).toBe('live');
  });

  it('seeds already present records even when their file clock is ahead of the process clock', async () => {
    const { root, add, watcher, database } = setup();
    const file = join(root, 'stream.jsonl');
    writeFileSync(file, '{"sessionId":"s"}\n{"id":"old","done":true}\n');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 60_000);
    let id: string;
    try { id = add({}, true); } finally { clock.mockRestore(); }
    watcher.onModuleInit();
    await watcher.readyFor(id);
    expect(database.stats()).toMatchObject({ events: 0, pending: 0 });
    appendFileSync(file, '{"id":"new","done":true}\n');
    await wait(() => expect(database.stats()).toMatchObject({ events: 1, pending: 1 }));
    expect(database.listEvents()[0]?.metadata.turn_id).toBe('new');
  });

  it('skips new offline files after an empty initial scan even with a fast process clock', async () => {
    const { root, add, watcher, database, config, ingestion, channels } = setup();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    let id: string;
    try { id = add({}, true); } finally { clock.mockRestore(); }
    watcher.onModuleInit();
    await watcher.readyFor(id);
    await watcher.onModuleDestroy();
    const file = join(root, 'offline.jsonl');
    writeFileSync(file, '{"sessionId":"s","id":"offline","done":true}\n');
    const restart = new CustomSessionWatcherService(new SessionSourcesService(config), database, channels, ingestion);
    restart.onModuleInit();
    try {
      await restart.readyFor(id);
      expect(database.stats()).toMatchObject({ events: 0, pending: 0 });
      appendFileSync(file, '{"id":"live","done":true}\n');
      await wait(() => expect(database.stats()).toMatchObject({ events: 1, pending: 1 }));
      expect(database.listEvents().map(event => event.metadata.turn_id)).toEqual(['live']);
    } finally { await restart.onModuleDestroy(); }
  });

  it('isolates offline changes and catches writes during initialization before Chokidar is ready', async () => {
    const { root, add, watcher, database, config, ingestion, channels } = setup();
    const log = join(root, 'log.jsonl');
    const snapshot = join(root, 'state.json');
    const state = (...ids: string[]) => JSON.stringify({ session: 's', turns: ids.map(id => ({ id, done: true })) });
    const line = (id: string) => JSON.stringify({ sessionId: 's', id, done: true }) + '\n';
    writeFileSync(log, line('history'));
    writeFileSync(snapshot, state('old'));
    const stream = add({}, true);
    const json = add({
      pattern: 'state.json', format: 'json', records: 'turns', fields: { sessionId: '@root.session', turnId: 'id' },
    }, true);
    watcher.onModuleInit();
    await Promise.all([watcher.readyFor(stream), watcher.readyFor(json)]);
    appendFileSync(log, line('retained'));
    await wait(() => expect(database.stats()).toMatchObject({ events: 1, pending: 1 }));
    await watcher.onModuleDestroy();

    appendFileSync(log, line('offline-log'));
    writeFileSync(snapshot, state('old', 'offline-snapshot'));
    const restart = new CustomSessionWatcherService(new SessionSourcesService(config), database, channels, ingestion);
    restart.onModuleInit();
    try {
      appendFileSync(log, line('live-log'));
      writeFileSync(snapshot + '.tmp', state('old', 'offline-snapshot', 'live-snapshot'));
      renameSync(snapshot + '.tmp', snapshot);
      writeFileSync(join(root, 'new.jsonl'), line('first-write'));
      await Promise.all([restart.readyFor(stream), restart.readyFor(json)]);
      await wait(() => expect(database.stats()).toMatchObject({ events: 4, pending: 4 }));
      expect(database.listEvents().map(event => event.metadata.turn_id).sort())
        .toEqual(['first-write', 'live-log', 'live-snapshot', 'retained']);
      appendFileSync(log, line('offline-log') + line('live-log') + line('next'));
      await wait(() => expect(database.stats()).toMatchObject({ events: 5, pending: 5 }));
      expect(database.listEvents()[0]?.metadata.turn_id).toBe('next');
    } finally { await restart.onModuleDestroy(); }
  });

  it('captures an append and snapshot replacement immediately after the save barrier', async () => {
    const { root, add, status, database, watcher } = setup();
    const log = join(root, 'turns.jsonl');
    const snapshot = join(root, 'state.json');
    writeFileSync(log, '{"sessionId":"s1"}\n{"id":"past","done":true}\n');
    writeFileSync(snapshot, '{"id":"job","done":false}');
    watcher.onModuleInit();
    const stream = add();
    const state = add({ pattern: 'state.json', format: 'json', fields: { sessionId: 'id', turnId: 'id' } });
    await Promise.all([watcher.readyFor(stream), watcher.readyFor(state)]);
    expect(status(stream).lastReadAt).toBeTruthy();
    expect(status(state).lastReadAt).toBeTruthy();
    appendFileSync(log, '{"id":"live","done":true}\n');
    writeFileSync(snapshot + '.tmp', '{"id":"job","done":true}');
    renameSync(snapshot + '.tmp', snapshot);
    await wait(() => expect(database.listEvents()).toHaveLength(2));
    expect(database.listEvents().map(event => event.metadata.turn_id).sort()).toEqual(['job', 'live']);
  });

  it('keeps an active reader’s boundary when a sibling rule on the same directory is added', async () => {
    const { root, add, database, watcher } = setup();
    const log = join(root, 'log.jsonl');
    writeFileSync(log, '{"sessionId":"s","id":"history","done":true}\n');
    writeFileSync(join(root, 'state.json'), '{"id":"history","done":true}');
    watcher.onModuleInit();
    const stream = add({}, true);
    appendFileSync(log, '{"id":"live","done":true}\n');
    const json = add({
      pattern: 'state.json', format: 'json', fields: { sessionId: 'id', turnId: 'id' },
    }, true);
    await Promise.all([watcher.readyFor(stream), watcher.readyFor(json)]);
    expect(database.stats()).toMatchObject({ events: 1, pending: 1 });
    expect(database.listEvents()[0]?.metadata.turn_id).toBe('live');
  });

  it('skips oversized lines through the next newline and recovers the first valid header', async () => {
    const { root, add, database, watcher } = setup();
    const file = join(root, 'large.jsonl');
    const oversized = JSON.stringify({ sessionId: 'skip', answer: 'x'.repeat(2 * 1024 * 1024) });
    writeFileSync(file, oversized + '\n{"sessionId":"header"}\n' + oversized);
    watcher.onModuleInit();
    const id = add();
    await watcher.readyFor(id);
    appendFileSync(file, '\n{"id":1,"done":true}\n');
    await wait(() => expect(database.listEvents()).toHaveLength(1));
    expect(database.listEvents()[0]?.metadata).toMatchObject({ session_id: 'header', turn_id: '1' });
  });

  it('starts and stops a new rule while the monitor is running', async () => {
    const { root, add, status, database, watcher, sources } = setup();
    watcher.onModuleInit();
    const id = add({
      format: 'json', pattern: 'job.json', fields: { sessionId: 'id', turnId: 'id' },
    });
    await wait(() => expect(status(id).files).toBe(0));
    writeFileSync(join(root, 'job.json'), '{"id":123,"done":true}');
    await wait(() => expect(database.listEvents()).toHaveLength(1));
    sources.remove(id, sources.get(id)!.revision);
    writeFileSync(join(root, 'job.json'), '{"id":124,"done":true}');
    await watcher.onModuleDestroy();
    expect(database.listEvents()).toHaveLength(1);
    expect(database.listEvents()[0]).toMatchObject({ client: id, metadata: { session_id: '123', turn_id: '123' } });
  });

  it('seeds complete history and resumes @first after restart, including a split UTF-8 row', async () => {
    const { root, add, status, database, watcher, config, channels } = setup();
    const file = join(root, 'stream.jsonl');
    const terminal = Buffer.from('{"done":true,"id":2,"answer":"新的回复"}\r\n');
    const cut = terminal.indexOf('新') + 1;
    writeFileSync(file, Buffer.concat([
      Buffer.from('{"sessionId":"s1"}\n{"id":1,"done":true}\n'), terminal.subarray(0, cut),
    ]));
    const id = add();
    watcher.onModuleInit();
    await wait(() => expect(status(id).lastReadAt).toBeTruthy());
    expect(database.listEvents()).toHaveLength(0);
    await watcher.onModuleDestroy();

    const fresh = new SessionSourcesService(config);
    const extensions = new ExtensionsService(fresh);
    const reopened = new DatabaseService(config, extensions);
    const ingestion = new EventIngestionService(reopened, config, extensions, { markMonitorVerified: vi.fn() } as never);
    const restart = new CustomSessionWatcherService(fresh, reopened, channels, ingestion);
    restart.onModuleInit();
    try {
      appendFileSync(file, terminal.subarray(cut));
      appendFileSync(file, 'broken\n{"id":1,"done":true}\n{"id":2,"done":true}\n{"id":3,"done":"true"}\n');
      await wait(() => expect(reopened.listEvents()).toHaveLength(1));
      const event = reopened.listEvents()[0]!;
      expect(reopened.getEvent(event.id, true)).toMatchObject({
        source: 'custom-session', client: id, answer_text: '新的回复', metadata: { session_id: 's1', turn_id: '2' },
      });
      expect(reopened.listDeliveries()).toHaveLength(0);
      expect(channels.deliveryChannels).not.toHaveBeenCalled();
    } finally {
      await restart.onModuleDestroy();
      extensions.onModuleDestroy();
      reopened.onModuleDestroy();
    }
  });

  it('detects a JSON transition after partial and atomic writes without replaying historical or repeated IDs', async () => {
    const { root, add, status, database, watcher, sources, saved } = setup();
    const file = join(root, 'state.json');
    const state = (done: boolean, id = 'live', answer = '') => JSON.stringify({
      sessionId: 's', turns: [{ id: 'old', done: true }, { id, done, answer }],
    });
    writeFileSync(file, state(false));
    const id = add({
      format: 'json', pattern: 'state.json', records: 'turns',
      fields: { sessionId: '@root.sessionId', turnId: 'id', answer: 'answer' },
    });
    watcher.onModuleInit();
    await wait(() => expect(status(id).lastReadAt).toBeTruthy());
    writeFileSync(file, '{"sessionId":"s","turns":[');
    await wait(() => expect(status(id).diagnostic).toContain('不完整'));
    expect(database.listEvents()).toHaveLength(0);
    writeFileSync(file + '.tmp', state(true));
    renameSync(file + '.tmp', file);
    await wait(() => expect(database.listEvents()).toHaveLength(1));
    const existing = database.listEvents()[0]!;
    const source = saved(id);
    sources.save({ ...source, notify: true, rule: { ...source.rule, name: '改名' } });
    writeFileSync(file, state(true, 'live', '补全'));
    await wait(() => expect(database.getEvent(existing.id, true)?.answer_text).toEqual('补全'));
    expect(database.listDeliveries()).toHaveLength(0);
    writeFileSync(file, state(true, 'next', '新回合'));
    await wait(() => expect(database.listDeliveries()).toHaveLength(1));
    expect(database.listEvents()).toHaveLength(2);
    expect(database.listDeliveries()[0]?.channel).toBe('apprise-webhook');
  });

  it('changes the baseline on rule edits and re-enabling without emitting past turns', async () => {
    const { root, add, status, database, watcher, sources, saved } = setup();
    const file = join(root, 'stream.jsonl');
    writeFileSync(file, '{"sessionId":"s"}\n{"id":1,"state":"done"}\n');
    const id = add();
    watcher.onModuleInit();
    await wait(() => expect(status(id).lastReadAt).toBeTruthy());
    const source = saved(id);
    sources.save({ ...source, rule: { ...source.rule, completion: { field: 'state', equals: 'done' } } });
    await wait(() => expect(status(id).lastReadAt).toBeTruthy());
    expect(database.listEvents()).toHaveLength(0);
    sources.save({ ...saved(id), enabled: false });
    appendFileSync(file, '{"id":2,"state":"done"}\n');
    sources.save({ ...saved(id), enabled: true });
    await wait(() => expect(status(id).lastReadAt).toBeTruthy());
    appendFileSync(file, '{"id":3,"state":"done"}\n');
    await wait(() => expect(database.listEvents()).toHaveLength(1));
    expect(database.listEvents()[0]?.metadata.turn_id).toEqual('3');
  });

  it('retains the initial watermark across batches, new files and rewrites', async () => {
    const { root, add, status, database, watcher } = setup();
    const file = join(root, 'long.jsonl');
    const row = (id: number, sessionId = 's') => JSON.stringify({ sessionId, id, done: true }) + '\n';
    const history = Array.from({ length: 300 }, (_, id) => row(id)).join('');
    writeFileSync(file, history);
    const id = add();
    watcher.onModuleInit();
    await wait(() => expect(status(id).lastReadAt).toBeTruthy());
    appendFileSync(file, row(300));
    await wait(() => expect(database.listEvents()).toHaveLength(1));
    writeFileSync(file, row(301, 'other') + ' '.repeat(history.length) + '\n');
    await wait(() => expect(database.listEvents()).toHaveLength(2));
    mkdirSync(join(root, 'project'));
    writeFileSync(join(root, 'project', 'turn.jsonl'), row(300, 'new-file'));
    await wait(() => expect(database.listEvents()).toHaveLength(3));
    expect(database.listEvents().map(event => event.metadata.session_id)).toEqual(['new-file', 'other', 's']);
  });

  it('rolls back the cursor, deduplication and outbox together after an ingest failure', async () => {
    const { root, add, status, database, watcher, ingestion } = setup();
    const file = join(root, 'file.jsonl');
    writeFileSync(file, '{"sessionId":"s"}\n');
    const id = add({}, true);
    watcher.onModuleInit();
    await wait(() => expect(status(id).lastReadAt).toBeTruthy());
    const real = ingestion.ingest.bind(ingestion);
    vi.spyOn(ingestion, 'ingest').mockImplementationOnce((...args) => {
      real(...args);
      throw new Error('rollback');
    });
    appendFileSync(file, '{"id":"x","done":true}\n{"id":"x","done":true}\n');
    await wait(() => expect(database.listDeliveries()).toHaveLength(1));
    expect(ingestion.ingest).toHaveBeenCalledTimes(2);
    expect(database.listEvents()).toHaveLength(1);
  });

  it('rejects an escaped link and keeps separate namespaces for rules sharing one root', async () => {
    const { root, dir, add, database, watcher, status } = setup();
    const outside = join(dir, 'external');
    mkdirSync(outside);
    const fixture = (id: string) => `{"sessionId":"s","id":"${id}","done":true}\n`;
    writeFileSync(join(outside, 'a-escape.jsonl'), fixture('private'));
    symlinkSync(outside, join(root, 'nested'), 'junction');
    writeFileSync(join(root, 'a-job.jsonl'), '');
    writeFileSync(join(root, 'b-job.jsonl'), '');
    const a = add({ pattern: '**/a-*.jsonl' });
    const b = add({ pattern: '**/b-*.jsonl' });
    watcher.onModuleInit();
    await wait(() => {
      expect(status(a).lastReadAt).toBeTruthy();
      expect(status(b).lastReadAt).toBeTruthy();
    });
    appendFileSync(join(root, 'a-job.jsonl'), fixture('same'));
    appendFileSync(join(root, 'b-job.jsonl'), fixture('same'));
    await wait(() => expect(database.listEvents()).toHaveLength(2));
    expect(new Set(database.listEvents().map(event => event.client))).toEqual(new Set([a, b]));
    expect(database.listEvents().every(event => event.metadata.turn_id === 'same')).toBe(true);
    expect(status(a).files).toBe(1);
  });
});
