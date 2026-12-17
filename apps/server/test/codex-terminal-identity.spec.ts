import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfigService } from '../src/config/app-config.service';
import { DatabaseService } from '../src/database/database.service';
import { parseCodexSessionLine } from '../src/events/codex-session-parser';
import { EventIngestionService } from '../src/events/event-ingestion.service';
import { normalizeEvent } from '../src/events/event-normalizer';
import { ExtensionsService } from '../src/extensions/extensions.service';

const watcher = (client: 'codex-cli' | 'codex-desktop' = 'codex-cli', turn = 'turn1') =>
  parseCodexSessionLine({
    timestamp: '2026-10-02T00:00:00.000Z', type: 'event_msg',
    payload: { type: 'task_complete', turn_id: turn, last_agent_message: 'final answer' },
  }, 'thread1', '', false, '', client);

const notify = {
  source: 'codex', client: 'codex-cli', kind: 'agent-turn-complete', status: 'completed',
  event_id: 'thread1:turn1:completed',
  metadata: { thread_id: 'thread1', turn_id: 'turn1', task_summary: 'question' },
};
const proxy = {
  ...notify, kind: 'completed', event_id: 'thread1:turn1:turn1:completed',
  metadata: { thread_id: 'thread1', turn_id: 'turn1' },
};

describe('Codex CLI file and HTTP terminals', () => {
  let database: DatabaseService;
  let ingestion: EventIngestionService;
  beforeEach(() => {
    const config = { dbPath: ':memory:', answerCaptureGraceMs: 0 } as AppConfigService;
    const extensions = new ExtensionsService();
    database = new DatabaseService(config, extensions);
    ingestion = new EventIngestionService(database, config, extensions, { markMonitorVerified: vi.fn() } as never);
  });
  afterEach(() => database.onModuleDestroy());

  it.each([
    ['file', 'notify', 'proxy'], ['file', 'proxy', 'notify'],
    ['notify', 'file', 'proxy'], ['notify', 'proxy', 'file'],
    ['proxy', 'notify', 'file'], ['proxy', 'file', 'notify'],
  ] as const)('joins %s, %s, %s without resending to a new subscription', (...order) => {
    const file = watcher();
    const events = { file: file.event!, notify: normalizeEvent(notify), proxy: normalizeEvent(proxy) };
    const results = order.map((key, i) => ingestion.ingest(
      events[key], i ? ['apprise-webhook', 'openclaw-qq'] : ['apprise-webhook'], key === 'file' ? file.answerSource : undefined,
    ));
    expect(results).toEqual([[1, true], [1, false], [1, false]]);
    expect(database.getEvent(1, true)).toMatchObject({
      source_event_id: notify.event_id, answer_text: 'final answer',
      metadata: { task_summary: 'question', timing: { completed_at: '2026-10-02T00:00:00.000Z' } },
    });
    expect(database.getDeliveriesForEvent(1).map(row => row.channel)).toEqual(['apprise-webhook']);
  });

  it.each(['interrupted', 'failed'])('joins only matching %s statuses from App Server', status => {
    const file = parseCodexSessionLine({
      type: 'event_msg',
      payload: status === 'interrupted' ? { type: 'turn_aborted', turn_id: 'turn1' }
        : { type: 'task_complete', turn_id: 'turn1', error: { message: 'invalid input' } },
    }, 'thread1', '', false, '', 'codex-cli');
    const protocol = normalizeEvent({ ...proxy, status, kind: status, event_id: `thread1:turn1:turn1:${status}` });
    expect(ingestion.ingest(protocol, [])).toEqual([1, true]);
    expect(ingestion.ingest(file.event!, ['apprise-webhook'])).toEqual([1, false]);
    expect(database.getDeliveriesForEvent(1)).toEqual([]);
    expect(ingestion.ingest(normalizeEvent(notify), [])).toEqual([2, true]);
  });

  it.each(['desktop-first', 'cli-first'])('keeps equal CLI and desktop IDs separate, %s', order => {
    const desktop = watcher('codex-desktop').event!;
    const cli = watcher().event!;
    const events = order === 'desktop-first' ? [desktop, cli] : [cli, desktop];
    for (const event of events) ingestion.ingest(event, []);
    const [cliId] = ingestion.ingest(normalizeEvent(notify), []);
    expect(database.getEvent(cliId)?.client).toBe('codex-cli');
    const [desktopId] = ingestion.ingest(desktop, []);
    expect(database.getEvent(desktopId)?.client).toBe('codex-desktop');
    expect(database.stats().events).toBe(2);
  });

  it.each([
    { ...notify, source: 'dashboard' }, { ...notify, kind: 'test_notification' },
    { ...notify, metadata: { ...notify.metadata, terminal: false } },
    { ...notify, metadata: { ...notify.metadata, turn_id: 'different' } },
    { ...notify, event_id: 'thread1:unknown-turn:completed', metadata: { ...notify.metadata, turn_id: 'unknown-turn' } },
    { ...proxy, kind: 'api_failed', status: 'failed', event_id: 'thread1:turn1:error:api_failed' },
  ])('does not join an ambiguous or non-terminal $kind record to a file', body => {
    ingestion.ingest(normalizeEvent(body), []);
    const turn = body.metadata.turn_id === 'unknown-turn' ? 'unknown-turn' : 'turn1';
    expect(ingestion.ingest(watcher('codex-cli', turn).event!, [])).toEqual([2, true]);
  });
});
