import { describe, expect, it, vi } from 'vitest';
import type { AppConfigService } from '../src/config/app-config.service';
import type { DatabaseService } from '../src/database/database.service';
import type { NormalizedEvent } from '../src/database/database.types';
import { EventIngestionService } from '../src/events/event-ingestion.service';
import { ExtensionsService } from '../src/extensions/extensions.service';

const event = (metadata: Record<string, unknown> = {}): NormalizedEvent => ({
  source_event_id: 'session:turn:completed', source: 'codex', client: 'codex-cli', kind: 'complete', status: 'completed',
  title: 'done', message: 'task', error_code: null, metadata,
});

const serviceFor = (insertEvent = vi.fn(() => [7, true, 1])) => ({
  insertEvent,
  database: { insertEvent } as unknown as DatabaseService,
  config: { answerCaptureGraceMs: 1_500, recoverableFailureGraceMs: 600_000 } as AppConfigService,
  extensions: new ExtensionsService(),
  markMonitorVerified: vi.fn(),
});

describe('EventIngestionService', () => {
  it('keeps Codex collaborator control traffic out of the outbox but preserves a mixed user request', () => {
    const setup = serviceFor();
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);
    const receipt = '<subagent_notification>completed</subagent_notification>';
    service.ingest(event({ task_summary: receipt }), ['openclaw-qq']);
    expect(setup.insertEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ notification_state: 'diagnostic', terminal: false }),
    }), [], 1500);
    service.ingest(event({ task_summary: receipt + '\n修复登录' }), ['openclaw-qq']);
    expect(setup.insertEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      metadata: { task_summary: '修复登录' },
    }), ['openclaw-qq'], 1500);
  });

  it('coalesces inserts into an anonymous refresh signal and ignores duplicates', async () => {
    vi.useFakeTimers();
    try {
      const setup = serviceFor();
      const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);
      const next = vi.fn();
      const subscription = service.changes.subscribe(next);
      service.ingest(event(), [], 'private text');
      service.ingest(event(), []);
      await vi.advanceTimersByTimeAsync(50);
      setup.insertEvent.mockReturnValue([7, false, 0]);
      service.ingest(event(), []);
      await vi.advanceTimersByTimeAsync(50);
      expect(next.mock.calls).toEqual([[{ data: 'refresh' }]]);
      service.onModuleDestroy();
      expect(subscription.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('persists a cleaned final answer and delays completed delivery briefly', () => {
    const setup = serviceFor();
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    expect(service.ingest(event(), ['apprise-webhook'], 'answer\nAuthorization: Bearer secret-token')).toEqual([7, true]);
    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { answer_text: 'answer\nAuthorization: <redacted>' },
    }), ['apprise-webhook'], 1_500);
    expect(setup.markMonitorVerified).toHaveBeenCalledWith('codex-cli', 'codex');
  });

  it('keeps the final answer when no notification channel is bound', () => {
    const setup = serviceFor(vi.fn(() => [7, true, 0]));
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    service.ingest(event(), [], 'private final answer');

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { answer_text: 'private final answer' },
    }), [], 1_500);
  });

  it('normalizes heartbeat findings before persistence and delivery', () => {
    const setup = serviceFor();
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    service.ingest({
      ...event({ task_summary: '<heartbeat>internal prompt</heartbeat>' }),
      source: 'codex-session',
      client: 'codex-desktop',
    }, ['apprise-webhook'], [
      '<heartbeat>',
      '<automation_id>vite-cli</automation_id>',
      '<decision>NOTIFY</decision>',
      '<message>Publish succeeded.</message>',
      '</heartbeat>',
    ].join('\n'));

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      title: 'vite-cli 有新进展',
      message: 'Publish succeeded.',
      metadata: {
        task_summary: 'vite-cli',
        automation_id: 'vite-cli',
        automation_decision: 'NOTIFY',
        answer_text: 'Publish succeeded.',
      },
    }), ['apprise-webhook'], 1_500);
  });

  it('keeps quiet heartbeat checks in history without creating notifications', () => {
    const setup = serviceFor(vi.fn(() => [7, true, 0]));
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    service.ingest({
      ...event(),
      source: 'codex-session',
      client: 'codex-desktop',
    }, ['apprise-webhook'], '<heartbeat><automation_id>vite-cli</automation_id><decision>DONT_NOTIFY</decision><message>Still running.</message></heartbeat>');

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      title: 'vite-cli 状态检查',
      message: 'Still running.',
      metadata: expect.objectContaining({
        automation_decision: 'DONT_NOTIFY',
        notification_state: 'diagnostic',
        terminal: false,
      }),
    }), [], 1_500);
  });

  it('does not reinterpret heartbeat-shaped answers from other clients', () => {
    const setup = serviceFor();
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);
    const answer = '<heartbeat><automation_id>vite-cli</automation_id><decision>DONT_NOTIFY</decision><message>Ordinary answer.</message></heartbeat>';

    service.ingest(event(), ['apprise-webhook'], answer);

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      title: 'done',
      message: 'task',
      metadata: { answer_text: answer },
    }), ['apprise-webhook'], 1_500);
  });

  it('does not persist an answer attached to a failed event', () => {
    const setup = serviceFor(vi.fn(() => [7, true, 0]));
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    service.ingest({ ...event({ answer_text: 'untrusted answer' }), status: 'failed' }, [], 'private answer');

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: {} }), [], 0);
  });

  it('uses a zero delivery delay for non-completed events', () => {
    const setup = serviceFor(vi.fn(() => [7, true, 1]));
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    service.ingest({ ...event(), status: 'interrupted' }, ['apprise-webhook'], 'ignored answer');

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: {} }), ['apprise-webhook'], 0);
  });

  it('holds recoverable provider failures until a follow-up can supersede them', () => {
    const setup = serviceFor(vi.fn(() => [7, true, 1]));
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    service.ingest({
      ...event({ session_id: 'session', failure_message: 'stream disconnected before completion' }),
      status: 'failed',
      message: 'stream disconnected before completion',
    }, ['apprise-webhook']);

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ notification_state: 'provisional' }),
    }), ['apprise-webhook'], 600_000);
  });

  it('does not create deliveries for tool-level diagnostics', () => {
    const setup = serviceFor(vi.fn(() => [7, true, 0]));
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    service.ingest({ ...event(), status: 'tool_failed', metadata: { session_id: 'session' } }, ['apprise-webhook']);

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ notification_state: 'diagnostic' }),
    }), [], 0);
  });

  it('does not verify dashboard events and rejects non-canonical clients', () => {
    const setup = serviceFor();
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    service.ingest({ ...event(), source: 'dashboard', client: 'codex-cli' }, []);
    expect(() => service.ingest({ ...event(), source: 'producer', client: 'unregistered-client' }, [])).toThrow('canonical extension key');

    expect(setup.markMonitorVerified).not.toHaveBeenCalled();
  });

  it('verifies a canonical Qoder Quest event independently', () => {
    const setup = serviceFor();
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, { markMonitorVerified: setup.markMonitorVerified } as never);

    service.ingest({ ...event(), source: 'qoder', client: 'qoder-quest' }, []);

    expect(setup.markMonitorVerified).toHaveBeenCalledWith('qoder-quest', 'qoder');
  });

  it('allows the first verified result from a missed application unless explicitly muted', () => {
    const setup = serviceFor();
    const settings = {
      snapshot: () => ({ hasVisiblePreference: false, visibleExtensions: [], monitorVerification: {} }),
      markMonitorVerified: setup.markMonitorVerified,
    };
    const scanner = { snapshot: () => ({ scanScope: 'host', scanStatus: 'reliable', platforms: {} }) };
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, settings as never, scanner as never);
    service.ingest({ ...event(), source: 'codex-session', client: 'codex-desktop' }, ['openclaw-qq']);
    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({ client: 'codex-desktop' }), ['openclaw-qq'], 1_500);
  });

  it('keeps hidden-platform events but does not create notification deliveries', () => {
    const setup = serviceFor(vi.fn(() => [7, true, 0]));
    const settings = {
      markMonitorVerified: setup.markMonitorVerified,
      snapshot: vi.fn(() => ({
        version: 1,
        notification: { taskLimit: 100, resultLimit: 2_000 },
        visibleExtensions: ['codex-cli'],
        visibleExtensionsConfigured: true,
        monitorVerification: {},
        hasVisiblePreference: true,
      })),
    };
    const scanner = {
      snapshot: vi.fn(() => ({
        scanScope: 'host',
        scanStatus: 'reliable',
        scannedAt: '2026-08-15T00:00:00.000Z',
        device: { os: 'windows', label: 'Windows', container: false },
        platforms: {
          'codex-cli': { detected: true, cliAvailable: true, running: false, monitorConfigured: true, detectionSignals: ['cli'] },
          'claude-cli': { detected: true, cliAvailable: true, running: false, monitorConfigured: true, detectionSignals: ['cli'] },
        },
      })),
    };
    const service = new EventIngestionService(setup.database, setup.config, setup.extensions, settings as never, scanner as never);

    service.ingest({ ...event(), source: 'claude', client: 'claude-cli' }, ['openclaw-qq', 'apprise-webhook']);

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({ client: 'claude-cli' }), [], 1_500);
  });

  it('keeps an attributed Desktop event hidden when only the CLI extension is visible', () => {
    const setup = serviceFor(vi.fn(() => [7, true, 0]));
    const settings = {
      markMonitorVerified: setup.markMonitorVerified,
      snapshot: vi.fn(() => ({
        visibleExtensions: ['codex-cli'],
        hasVisiblePreference: true,
      })),
    };
    const scanner = {
      snapshot: vi.fn(() => ({
        scanStatus: 'reliable',
        platforms: {
          'codex-cli': { detected: true },
          'codex-desktop': { detected: true },
        },
      })),
    };
    const service = new EventIngestionService(
      setup.database, setup.config, setup.extensions, settings as never, scanner as never,
    );

    service.ingest({
      ...event(),
      source: 'codex-session',
      client: 'codex-desktop',
    }, ['openclaw-qq']);

    expect(setup.insertEvent).toHaveBeenCalledWith(expect.objectContaining({
      client: 'codex-desktop',
    }), [], 1_500);
  });
});
