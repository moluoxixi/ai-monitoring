import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Sqlite from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfigService } from '../src/config/app-config.service';
import { DatabaseService } from '../src/database/database.service';
import { ExtensionsService } from '../src/extensions/extensions.service';
import type { NormalizedEvent } from '../src/database/database.types';
import { parseClaudeDesktopTranscriptLine } from '../src/events/claude-desktop-audit-watcher.service';
import { EventIngestionService } from '../src/events/event-ingestion.service';
import { normalizeEvent } from '../src/events/event-normalizer';

const directories: string[] = [];

const event = (metadata: Record<string, unknown>, message: string): NormalizedEvent => ({
  source_event_id: 'session:turn:failed',
  source: 'codex-session',
  client: 'codex-cli',
  kind: 'task_complete',
  status: 'failed',
  title: 'Codex task failed',
  message,
  error_code: 'other',
  metadata,
});

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('DatabaseService idempotent event enrichment', () => {
  it.each(['hook-first', 'watcher-first'] as const)(
    'deduplicates Claude Desktop hook and watcher terminals when %s',
    (order) => {
      const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
      directories.push(directory);
      const database = new DatabaseService(
        { dbPath: join(directory, 'monitor.db') } as AppConfigService,
        new ExtensionsService(),
      );
      const ingestion = new EventIngestionService(
        database,
        { answerCaptureGraceMs: 0, recoverableFailureGraceMs: 0 } as AppConfigService,
        new ExtensionsService(),
        { markMonitorVerified: vi.fn() } as never,
      );
      const producerEventId = 'claude-desktop:assistant:message-1:completed';
      const hookEvent = normalizeEvent({
        source: 'claude-desktop',
        client: 'claude-desktop',
        event_id: producerEventId,
        kind: 'Stop',
        status: 'completed',
        title: 'Claude Desktop task completed',
        message: 'Claude Desktop task completed',
        metadata: { session_id: 'session', turn_id: 'message-1' },
      });
      const prompt = parseClaudeDesktopTranscriptLine(JSON.stringify({
        type: 'user', entrypoint: 'claude-desktop-3p', sessionId: 'session',
        message: { role: 'user', content: 'desktop question' },
      }));
      const watcher = parseClaudeDesktopTranscriptLine(JSON.stringify({
        type: 'assistant', entrypoint: 'claude-desktop-3p', sessionId: 'session',
        message: { id: 'message-1', role: 'assistant', stop_reason: 'end_turn', content: 'desktop answer' },
      }), prompt.sessionId, prompt.taskSummary, prompt.answerSource, prompt.desktopTranscript);
      expect(watcher.event?.source_event_id).toBe(hookEvent.source_event_id);

      const ingestHook = () => ingestion.ingest(hookEvent, ['apprise-webhook']);
      const ingestWatcher = () => ingestion.ingest(watcher.event!, ['apprise-webhook'], watcher.answerSource);
      if (order === 'hook-first') {
        ingestHook();
        ingestWatcher();
      } else {
        ingestWatcher();
        ingestHook();
      }

      const events = database.listEvents(10);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        source: 'claude-desktop',
        client: 'claude-desktop',
        metadata: { session_id: 'session', turn_id: 'message-1', task_summary: 'desktop question' },
      });
      expect(database.getEvent(events[0]!.id, true)?.answer_text).toBe('desktop answer');
      expect(database.getDeliveriesForEvent(events[0]!.id)).toHaveLength(1);
      database.onModuleDestroy();
    },
  );

  it('adds missing task and failure details without creating a duplicate event', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const database = new DatabaseService(
      { dbPath: join(directory, 'monitor.db') } as AppConfigService,
      new ExtensionsService(),
    );

    expect(database.insertEvent(event({}, 'Codex turn failed'), [])[1]).toBe(true);
    expect(database.insertEvent(event({
      task_summary: '修复登录失败',
      failure_message: 'unexpected status 502 Bad Gateway',
    }, '提问：修复登录失败'), [])[1]).toBe(false);

    expect(database.listEvents(10)).toEqual([
      expect.objectContaining({
        message: '提问：修复登录失败',
        metadata: {
          task_summary: '修复登录失败',
          failure_message: 'unexpected status 502 Bad Gateway',
        },
      }),
    ]);
    database.onModuleDestroy();
  });

  it('returns a cleaned answer only from the explicit detail projection', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const database = new DatabaseService(
      { dbPath: join(directory, 'monitor.db') } as AppConfigService,
      new ExtensionsService(),
    );
    const completed = {
      ...event({ answer_source: 'temporary', answer_text: '完整回答' }, '提问：检查详情'),
      source_event_id: 'session:turn:completed',
      status: 'completed',
      error_code: null,
    };

    const [id] = database.insertEvent(completed, ['apprise-webhook']);

    expect(database.listEvents(10)[0]).not.toHaveProperty('answer_text');
    expect(database.getEvent(id)).not.toHaveProperty('answer_text');
    expect(database.getEvent(id, true)?.answer_text).toBe('完整回答');
    expect(database.getEvent(id, true)?.metadata).not.toHaveProperty('answer_source');
    expect(database.getEvent(id, true)?.metadata).not.toHaveProperty('answer_text');
    expect(JSON.stringify(database.listDeliveries(10))).not.toContain('完整回答');
    database.onModuleDestroy();
  });

  it('preserves quiet heartbeat metadata across idempotent watcher replays', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const database = new DatabaseService(
      { dbPath: join(directory, 'monitor.db') } as AppConfigService,
      new ExtensionsService(),
    );
    const quietHeartbeat = {
      ...event({
        task_summary: 'vite-cli',
        automation_id: 'vite-cli',
        automation_decision: 'DONT_NOTIFY',
        notification_state: 'diagnostic',
        terminal: false,
        answer_text: 'Still running.',
      }, 'Still running.'),
      source_event_id: 'session:heartbeat-turn:completed',
      client: 'codex-desktop',
      status: 'completed',
      title: 'vite-cli 状态检查',
      error_code: null,
    };

    expect(database.insertEvent(quietHeartbeat, [])[1]).toBe(true);
    expect(database.insertEvent(quietHeartbeat, [])[1]).toBe(false);
    expect(database.listEvents(10)[0]).toEqual(expect.objectContaining({
      title: 'vite-cli 状态检查',
      message: 'Still running.',
      metadata: expect.objectContaining({
        automation_decision: 'DONT_NOTIFY',
        notification_state: 'diagnostic',
        terminal: false,
      }),
    }));
    expect(database.getDeliveriesForEvent(database.listEvents(10)[0]!.id)).toEqual([]);
    database.onModuleDestroy();
  });

  it('adds the answer column to an existing database without rebuilding events', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const dbPath = join(directory, 'monitor.db');
    const legacy = new Sqlite(dbPath);
    legacy.exec(`
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_event_id TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        client TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        error_code TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
    `);
    legacy.close();

    const database = new DatabaseService({ dbPath } as AppConfigService, new ExtensionsService());
    const completed = {
      ...event({ answer_text: '迁移后的回答' }, '提问：迁移测试'),
      source_event_id: 'legacy:turn:completed',
      status: 'completed',
      error_code: null,
    };
    const [id] = database.insertEvent(completed, []);

    expect(database.getEvent(id, true)?.answer_text).toBe('迁移后的回答');
    database.onModuleDestroy();
  });

  it('adds reply routing columns and the inbound idempotency table to an existing outbox', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const dbPath = join(directory, 'monitor.db');
    const legacy = new Sqlite(dbPath);
    legacy.exec(`
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_event_id TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        client TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        error_code TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        answer_text TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        last_error TEXT,
        sent_at TEXT,
        lease_token TEXT,
        lease_expires_at TEXT,
        UNIQUE(event_id, channel)
      );
    `);
    legacy.close();

    const database = new DatabaseService({ dbPath } as AppConfigService, new ExtensionsService());
    database.onModuleDestroy();
    const migrated = new Sqlite(dbPath, { readonly: true });
    const deliveryColumns = (migrated.pragma('table_info(deliveries)') as Array<{ name: string }>).map((column) => column.name);
    expect(deliveryColumns).toEqual(expect.arrayContaining(['reply_token', 'reply_expires_at', 'reply_thread_id']));
    expect(migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'inbound_replies'").get())
      .toEqual({ name: 'inbound_replies' });
    migrated.close();
  });

  it('migrates legacy client values to canonical runtime keys on startup', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const dbPath = join(directory, 'monitor.db');
    const legacy = new Sqlite(dbPath);
    legacy.exec(`
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_event_id TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        client TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        error_code TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      INSERT INTO events (source_event_id, source, client, kind, status, title, message, created_at)
      VALUES ('legacy:1', 'codex', 'codex', 'complete', 'completed', 'legacy', 'legacy', '2026-08-14T00:00:00+00:00');
    `);
    legacy.close();

    const database = new DatabaseService({ dbPath } as AppConfigService, new ExtensionsService());
    expect(database.listEvents(10)[0]?.client).toBe('codex-cli');
    database.onModuleDestroy();
    const reopened = new Sqlite(dbPath, { readonly: true });
    expect(reopened.prepare('SELECT client FROM events WHERE source_event_id = ?').get('legacy:1')).toEqual({ client: 'codex-cli' });
    reopened.close();
  });

  it('returns only the deliveries belonging to one event', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const database = new DatabaseService(
      { dbPath: join(directory, 'monitor.db') } as AppConfigService,
      new ExtensionsService(),
    );

    const first = database.insertEvent(event({}, '第一个任务'), ['apprise-webhook'])[0];
    database.insertEvent({ ...event({}, '第二个任务'), source_event_id: 'session:turn:other' }, ['openclaw-qq']);

    expect(database.getDeliveriesForEvent(first)).toEqual([
      expect.objectContaining({ event_id: first, channel: 'apprise-webhook', state: 'pending' }),
    ]);
    database.onModuleDestroy();
  });

  it('claims due deliveries from different events in the same batch', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const database = new DatabaseService(
      { dbPath: join(directory, 'monitor.db') } as AppConfigService,
      new ExtensionsService(),
    );
    const first = database.insertEvent(event({}, '第一个任务'), ['openclaw-qq'])[0];
    const second = database.insertEvent({
      ...event({}, '第二个任务'),
      source_event_id: 'session:turn:second',
    }, ['openclaw-weixin'])[0];

    const claimed = database.claimDueDeliveries(
      new Date(Date.now() + 1_000).toISOString().replace(/\.\d{3}Z$/, '+00:00'),
      2,
    );

    expect(claimed.map((row) => row.event_id)).toEqual([first, second]);
    expect(claimed.every((row) => typeof row.event_created_at === 'string')).toBe(true);
    database.onModuleDestroy();
  });

  it('suppresses pending provisional failures for a follow-up session', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const database = new DatabaseService(
      { dbPath: join(directory, 'monitor.db') } as AppConfigService,
      new ExtensionsService(),
    );
    const provisional = database.insertEvent({
      ...event({ session_id: 'session', notification_state: 'provisional', failure_message: 'stream disconnected' }, 'stream disconnected'),
      source_event_id: 'session:turn:provisional',
    }, ['apprise-webhook'], 600_000)[0];

    expect(database.suppressProvisionalFailures('codex-cli', 'session')).toBe(1);
    expect(database.getDeliveriesForEvent(provisional)).toEqual([
      expect.objectContaining({ state: 'dead', last_error: 'superseded by a follow-up turn' }),
    ]);
    expect(database.getEvent(provisional)?.metadata).toMatchObject({ notification_state: 'suppressed' });
    database.onModuleDestroy();
  });

  it('also suppresses a provisional failure already claimed by the worker', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const database = new DatabaseService(
      { dbPath: join(directory, 'monitor.db') } as AppConfigService,
      new ExtensionsService(),
    );
    const provisional = database.insertEvent({
      ...event({ session_id: 'claimed-session', notification_state: 'provisional', failure_message: '502 upstream' }, '502 upstream'),
      source_event_id: 'claimed:turn:provisional',
    }, ['apprise-webhook'])[0];
    const claimed = database.claimDueDeliveries(utcNowForTest(), 20);

    expect(claimed).toHaveLength(1);
    expect(database.suppressProvisionalFailures('codex-cli', 'claimed-session')).toBe(1);
    expect(database.getDeliveriesForEvent(provisional)).toEqual([
      expect.objectContaining({ state: 'dead', lease_token: null, last_error: 'superseded by a follow-up turn' }),
    ]);
    database.onModuleDestroy();
  });

  it('cancels only outstanding deliveries of the previous recipient and fences late completions', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const db = new DatabaseService({ dbPath: join(directory, 'monitor.db') } as AppConfigService, new ExtensionsService());
    try {
      const qq = 'openclaw-qq';
      const wx = 'openclaw-weixin';
      const now = utcNowForTest();
      const insert = (id: string, channels = [qq]) =>
        db.insertEvent({ ...event({}, id), source_event_id: id }, channels);
      insert('sent');
      insert('will-retry');
      insert('in-flight', [qq, wx]);
      const [sent, retry, active, other] = db.claimDueDeliveries(now);
      expect(db.markClaimedDelivery(sent!.id, sent!.lease_token!, {
        state: 'sent', attempts: 1, sentAt: now, nextAttemptAt: now,
      })).toBe(true);
      const update = { state: 'retrying', attempts: 1, nextAttemptAt: now };
      expect(db.markClaimedDelivery(retry!.id, retry!.lease_token!, update)).toBe(true);
      insert('pending');
      expect(db.cancelPendingChannelDeliveries(qq)).toBe(3);
      expect(db.cancelPendingChannelDeliveries(qq)).toBe(0);
      expect(db.isClaimedDeliveryActive(active!.id, active!.lease_token!)).toBe(false);
      expect(db.markClaimedDelivery(active!.id, active!.lease_token!, update)).toBe(false);
      expect(db.isClaimedDeliveryActive(other!.id, other!.lease_token!)).toBe(true);
      expect(db.listDeliveries().filter((item) => item.channel === qq).map((item) => item.state))
        .toEqual(['archived', 'archived', 'archived', 'sent']);
    } finally {
      db.onModuleDestroy();
    }
  });

  it('matches the other source total and still supports filtering an exact custom name', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const db = new DatabaseService({ dbPath: join(directory, 'monitor.db') } as AppConfigService, new ExtensionsService());
    try {
      for (const client of ['codex-cli', 'missing-a', 'missing-b']) {
        db.insertEvent({ ...event({}, client), client, source_event_id: client }, ['apprise-webhook']);
      }
      expect(db.countEventsByClient().get('other')).toBe(2);
      expect(db.listEvents(10, 'other').map((item) => item.source_event_id)).toEqual(['missing-b', 'missing-a']);
      expect(db.listDeliveries(10, 'other')).toHaveLength(2);
      expect(db.listEvents(10, 'missing-a')).toHaveLength(1);
      expect(db.listDeliveries(10, 'missing-a')).toHaveLength(1);
    } finally {
      db.onModuleDestroy();
    }
  });

  it('claims a due delivery only once across database connections and fences stale workers', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const config = { dbPath: join(directory, 'monitor.db') } as AppConfigService;
    const first = new DatabaseService(config, new ExtensionsService());
    const second = new DatabaseService(config, new ExtensionsService());
    const [eventId, , deliveriesAdded] = first.insertEvent(event({}, 'Codex turn failed'), ['apprise-webhook']);
    expect(deliveriesAdded).toBe(1);
    const claimTime = new Date(Date.now() + 1_000).toISOString().replace(/\.\d{3}Z$/, '+00:00');

    const firstClaim = first.claimDueDeliveries(claimTime, 20, 1_000);
    const secondClaim = second.claimDueDeliveries(claimTime, 20, 1_000);

    expect(firstClaim).toHaveLength(1);
    expect(firstClaim[0]).toMatchObject({ event_id: eventId, channel: 'apprise-webhook', state: 'claimed' });
    expect(firstClaim[0]?.lease_token).toBeTruthy();
    expect(secondClaim).toEqual([]);
    expect(first.retryDelivery(firstClaim[0]!.id)).toBe(false);

    const reclaimTime = new Date(Date.parse(claimTime) + 2_000).toISOString().replace(/\.\d{3}Z$/, '+00:00');
    const reclaimed = second.claimDueDeliveries(reclaimTime, 20, 1_000);
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]?.lease_token).not.toBe(firstClaim[0]?.lease_token);
    expect(first.markClaimedDelivery(firstClaim[0]!.id, firstClaim[0]!.lease_token!, {
      state: 'sent', attempts: 1, nextAttemptAt: reclaimTime, sentAt: reclaimTime,
    })).toBe(false);
    expect(second.markClaimedDelivery(reclaimed[0]!.id, reclaimed[0]!.lease_token!, {
      state: 'sent', attempts: 1, nextAttemptAt: reclaimTime, sentAt: reclaimTime,
    })).toBe(true);

    first.onModuleDestroy();
    second.onModuleDestroy();
  });

  it('creates stable reply routes for completed Codex and Claude CLI/Desktop QQ deliveries', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const database = new DatabaseService(
      { dbPath: join(directory, 'monitor.db') } as AppConfigService,
      new ExtensionsService(),
    );
    const [eventId] = database.insertEvent({
      ...event({ thread_id: 'thread-123', answer_text: 'done' }, 'finish the task'),
      source_event_id: 'thread-123:turn-1:completed',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq', 'apprise-webhook']);
    const qq = database.getDeliveriesForEvent(eventId).find((row) => row.channel === 'openclaw-qq')!;
    const webhook = database.getDeliveriesForEvent(eventId).find((row) => row.channel === 'apprise-webhook')!;

    const first = database.ensureDeliveryReplyRoute(qq.id, 86_400_000);
    const second = database.ensureDeliveryReplyRoute(qq.id, 86_400_000);

    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second).toBe(first);
    expect(database.ensureDeliveryReplyRoute(webhook.id, 86_400_000)).toBeNull();
    expect(database.listDeliveries(10).some((row) => 'reply_token' in row || 'reply_thread_id' in row)).toBe(false);
    expect(database.resolveReplyRoute(first!)).toMatchObject({
      delivery_id: qq.id,
      event_id: eventId,
      channel: 'openclaw-qq',
      reply_thread_id: null,
      client: 'codex-cli',
      metadata: { thread_id: 'thread-123' },
    });
    expect(database.resolveReplyRouteForEvent(eventId)).toMatchObject({
      delivery_id: qq.id,
      event_id: eventId,
      channel: 'openclaw-qq',
      reply_thread_id: null,
      client: 'codex-cli',
      metadata: { thread_id: 'thread-123' },
    });
    expect(database.resolveReplyRouteForEvent(eventId + 1_000)).toBeNull();

    const [desktopEventId] = database.insertEvent({
      ...event({ thread_id: 'desktop-thread-1', answer_text: 'done' }, 'continue desktop task'),
      source_event_id: 'desktop-thread-1:turn-1:completed',
      client: 'codex-desktop',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq']);
    const desktopDelivery = database.getDeliveriesForEvent(desktopEventId)[0]!;
    const desktopToken = database.ensureDeliveryReplyRoute(desktopDelivery.id, 86_400_000);

    expect(desktopToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(database.resolveReplyRoute(desktopToken!)).toMatchObject({
      delivery_id: desktopDelivery.id,
      event_id: desktopEventId,
      reply_thread_id: null,
      client: 'codex-desktop',
      metadata: { thread_id: 'desktop-thread-1' },
    });
    expect(database.resolveReplyRouteForEvent(desktopEventId)).toMatchObject({
      delivery_id: desktopDelivery.id,
      reply_thread_id: null,
      client: 'codex-desktop',
    });
    expect(database.advanceReplyThreadId(desktopDelivery.id, null, 'fork-thread-1')).toBe('fork-thread-1');
    expect(database.advanceReplyThreadId(desktopDelivery.id, 'fork-thread-1', 'fork-thread-2')).toBe('fork-thread-2');
    expect(database.advanceReplyThreadId(desktopDelivery.id, 'fork-thread-1', 'fork-thread-loser')).toBe('fork-thread-2');
    expect(database.resolveReplyRoute(desktopToken!)).toMatchObject({ reply_thread_id: 'fork-thread-2' });
    expect(database.listDeliveries(10).some((row) => 'reply_thread_id' in row)).toBe(false);

    for (const client of ['claude-cli', 'claude-desktop', 'qoder-cli'] as const) {
      const sessionId = `${client}-session-1`;
      const [sessionEventId] = database.insertEvent({
        ...event({ session_id: sessionId, cwd: 'D:\\project', answer_text: 'done' }, `continue ${client}`),
        source_event_id: `${sessionId}:turn-1:completed`,
        client,
        status: 'completed',
        error_code: null,
      }, ['openclaw-qq']);
      const sessionDelivery = database.getDeliveriesForEvent(sessionEventId)[0]!;
      const sessionToken = database.ensureDeliveryReplyRoute(sessionDelivery.id, 86_400_000);

      expect(sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(database.resolveReplyRouteForEvent(sessionEventId)).toMatchObject({
        delivery_id: sessionDelivery.id,
        event_id: sessionEventId,
        reply_thread_id: null,
        client,
        metadata: { session_id: sessionId, cwd: 'D:\\project' },
      });
    }

    const [failedEventId] = database.insertEvent({
      ...event({ thread_id: 'desktop-thread-failed' }, 'failed desktop task'),
      source_event_id: 'desktop-thread-failed:turn-1:failed',
      client: 'codex-desktop',
    }, ['openclaw-qq']);
    const [missingThreadEventId] = database.insertEvent({
      ...event({}, 'desktop task without thread'),
      source_event_id: 'desktop-thread-missing:turn-1:completed',
      client: 'codex-desktop',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq']);
    const [unknownClaudeSessionEventId] = database.insertEvent({
      ...event({ session_id: 'unknown-session' }, 'Claude task without a usable session'),
      source_event_id: 'claude-session-unknown:turn-1:completed',
      client: 'claude-desktop',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq']);
    const [questEventId] = database.insertEvent({
      ...event({ session_id: 'task-123.session.execution' }, 'Qoder Quest task'),
      source_event_id: 'qoder-quest:turn-1:completed',
      client: 'qoder-quest',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq']);
    const [qoderDesktopEventId] = database.insertEvent({
      ...event({ session_id: 'qoder-desktop-session' }, 'Qoder Desktop task'),
      source_event_id: 'qoder-desktop:turn-1:completed',
      client: 'qoder-desktop',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq']);
    expect(database.ensureDeliveryReplyRoute(database.getDeliveriesForEvent(failedEventId)[0]!.id, 86_400_000)).toBeNull();
    expect(database.ensureDeliveryReplyRoute(database.getDeliveriesForEvent(missingThreadEventId)[0]!.id, 86_400_000)).toBeNull();
    expect(database.ensureDeliveryReplyRoute(
      database.getDeliveriesForEvent(unknownClaudeSessionEventId)[0]!.id,
      86_400_000,
    )).toBeNull();
    expect(database.ensureDeliveryReplyRoute(database.getDeliveriesForEvent(questEventId)[0]!.id, 86_400_000)).toBeNull();
    expect(database.ensureDeliveryReplyRoute(database.getDeliveriesForEvent(qoderDesktopEventId)[0]!.id, 86_400_000)).toBeNull();
    database.onModuleDestroy();
  });

  it('backfills unexpired sent Qoder CLI reply routes on upgrade only', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const dbPath = join(directory, 'monitor.db');
    const config = { dbPath, replyRouteTtlMs: 86_400_000 } as AppConfigService;
    const first = new DatabaseService(config, new ExtensionsService());
    const [cliEventId] = first.insertEvent({
      ...event({ session_id: 'qoder-cli-session' }, 'Qoder CLI task'),
      source_event_id: 'qoder-cli-session:turn-1:completed',
      client: 'qoder-cli',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq']);
    const [desktopEventId] = first.insertEvent({
      ...event({ session_id: 'qoder-desktop-session' }, 'Qoder Desktop task'),
      source_event_id: 'qoder-desktop-session:turn-1:completed',
      client: 'qoder-desktop',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq']);
    const [expiredEventId] = first.insertEvent({
      ...event({ session_id: 'expired-qoder-cli-session' }, 'Expired Qoder CLI task'),
      source_event_id: 'expired-qoder-cli-session:turn-1:completed',
      client: 'qoder-cli',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq']);
    first.onModuleDestroy();

    const raw = new Sqlite(dbPath);
    const recent = new Date(Date.now() - 60_000).toISOString().replace(/\.\d{3}Z$/, '+00:00');
    const expired = new Date(Date.now() - 2 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, '+00:00');
    raw.prepare("UPDATE deliveries SET state = 'sent', sent_at = ? WHERE event_id IN (?, ?)")
      .run(recent, cliEventId, desktopEventId);
    raw.prepare("UPDATE deliveries SET state = 'sent', sent_at = ? WHERE event_id = ?")
      .run(expired, expiredEventId);
    raw.close();

    const upgraded = new DatabaseService(config, new ExtensionsService());
    expect(upgraded.resolveReplyRouteForEvent(cliEventId)).toMatchObject({
      event_id: cliEventId,
      client: 'qoder-cli',
      metadata: { session_id: 'qoder-cli-session' },
    });
    expect(upgraded.resolveReplyRouteForEvent(desktopEventId)).toBeNull();
    expect(upgraded.resolveReplyRouteForEvent(expiredEventId)).toBeNull();
    upgraded.onModuleDestroy();
  });

  it('deduplicates inbound replies by channel and external message id', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-db-'));
    directories.push(directory);
    const database = new DatabaseService(
      { dbPath: join(directory, 'monitor.db') } as AppConfigService,
      new ExtensionsService(),
    );
    const [eventId] = database.insertEvent({
      ...event({ thread_id: 'thread-123' }, 'finish the task'),
      source_event_id: 'thread-123:turn-2:completed',
      status: 'completed',
      error_code: null,
    }, ['openclaw-qq']);
    const deliveryId = database.getDeliveriesForEvent(eventId)[0]!.id;
    const input = {
      channel: 'openclaw-qq', externalMessageId: 'qq-message-1', deliveryId,
      senderId: 'user-1', accountId: 'default', text: 'continue',
    };

    const first = database.claimInboundReply(input);
    const duplicate = database.claimInboundReply(input);
    database.markInboundReply(first.reply.id, 'accepted');
    const accepted = database.claimInboundReply(input);

    expect(first.inserted).toBe(true);
    expect(duplicate).toMatchObject({ inserted: false, reply: { id: first.reply.id, state: 'processing' } });
    expect(accepted).toMatchObject({ inserted: false, reply: { id: first.reply.id, state: 'accepted' } });
    database.onModuleDestroy();
  });
});

const utcNowForTest = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
