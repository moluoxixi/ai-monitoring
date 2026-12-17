import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChannelsService } from '../src/channels/channels.service';
import type { AppConfigService } from '../src/config/app-config.service';
import { DatabaseService, utcNow } from '../src/database/database.service';
import { notificationMessage } from '../src/deliveries/delivery-worker.service';
import { EventIngestionService } from '../src/events/event-ingestion.service';
import { scopedSourceEventId } from '../src/events/event-normalizer';
import { EventsController } from '../src/events/events.controller';
import { ExtensionsController } from '../src/extensions/extensions.controller';
import { ExtensionsService } from '../src/extensions/extensions.service';
import type { PlatformScannerService } from '../src/extensions/platform-scanner.service';
import { SessionSourcesService } from '../src/session-sources/session-sources.service';
import { UserSettingsService } from '../src/settings/user-settings.service';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function createFixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'file-extensions-'));
  cleanup.push(() => rmSync(dataRoot, { recursive: true, force: true }));
  const input = join(dataRoot, 'input');
  mkdirSync(input);
  const config = {
    dataRoot, dbPath: join(dataRoot, 'monitor.db'), userSettingsPath: join(dataRoot, 'settings.json'),
    sessionRoots: JSON.stringify([input]), codexSessionsPath: join(dataRoot, 'codex'),
    claudeDesktopTranscriptsPath: join(dataRoot, 'claude'), qoderSessionsPath: join(dataRoot, 'qoder'),
    answerCaptureGraceMs: 0,
  } as AppConfigService;
  const registry = new SessionSourcesService(config);
  const extensions = new ExtensionsService(registry);
  const settings = new UserSettingsService(config, extensions);
  const database = new DatabaseService(config, extensions);
  cleanup.push(() => { database.onModuleDestroy(); extensions.onModuleDestroy(); });
  const channels = { deliveryChannels: () => ['openclaw-qq'], snapshot: async () => [] } as unknown as ChannelsService;
  const scanner = { snapshot: () => ({ scanStatus: 'reliable', platforms: {} }) } as unknown as PlatformScannerService;
  const ingestion = new EventIngestionService(database, config, extensions, settings, scanner);
  const events = new EventsController(database, channels, extensions, ingestion);
  const cards = new ExtensionsController(extensions, channels, database, scanner, settings);
  const root = registry.catalog().roots.find(entry => !entry.preset)!;
  const create = (pattern: string, notify = false) => {
    const rule = {
      version: 1, preset: 'custom', name: '本地助手', format: 'jsonl', root: root.path, pattern,
      completion: { field: 'finished', equals: true }, fields: { sessionId: 'session', turnId: 'turn' },
    };
    const { sources } = registry.save({ rootId: root.id, rule, enabled: true, notify });
    return sources.find(source => source.rule.pattern === pattern)!;
  };
  return { config, registry, extensions, settings, database, ingestion, events, cards, create };
}

const event = (client: string, turn = 'turn') => ({
  client, source: 'custom-session', kind: 'completion', status: 'completed', error_code: null,
  source_event_id: scopedSourceEventId('custom-session', client, turn),
  title: '任务完成', message: '完成', metadata: { session_id: 'session', turn_id: turn },
});

describe('custom file extension registration', () => {
  it('isolates same-named sources and keeps disabled and retired histories available across restarts', async () => {
    const { config, registry, extensions, settings, database, ingestion, cards, create } = createFixture();
    const a = create('a.jsonl');
    const b = create('b.jsonl', true);
    expect(extensions.resolve(a.id, 'custom')).toBe(a.id);
    expect(extensions.resolve(a.id, 'cli')).toBe('other');
    expect(settings.defaultVisibleExtensions()).toContain(b.id);
    const [local] = ingestion.ingest(event(a.id), ['openclaw-qq']);
    const [outbound] = ingestion.ingest(event(b.id), ['openclaw-qq']);
    expect(local).not.toBe(outbound);
    expect(database.getDeliveriesForEvent(local)).toEqual([]);
    const [delivery] = database.getDeliveriesForEvent(outbound);
    expect(database.ensureDeliveryReplyRoute(delivery!.id, 60_000)).toBeNull();

    const { id, revision, rootId, rule } = b;
    registry.save({ id, revision, rootId, rule: { ...rule, name: '新名称' }, enabled: true, notify: true });
    const [row] = database.claimDueDeliveries(utcNow());
    expect(notificationMessage(row!)).toContain('(新名称) 任务已完成');
    const initial = await cards.list();
    expect(initial.visibleEventCount).toBe(2);
    expect(initial.extensions.find(card => card.key === id)).toMatchObject({
      label: '新名称', runtime: 'custom', event_count: 1, monitorVerified: true, detected: false,
      adapter: { active: true, capabilities: { completed: true, failed: false, interrupted: false } },
    });
    cards.savePreferences({ visibleExtensions: [id] });
    registry.save({ id, revision: revision + 1, rootId, rule, enabled: false, notify: true });
    expect(() => ingestion.ingest(event(id), [])).toThrow('inactive');
    registry.remove(id, revision + 2);
    expect((await cards.list()).visibleEventCount).toBe(1);
    const reloaded = new ExtensionsService(new SessionSourcesService(config));
    expect(reloaded.get(id)).toMatchObject({ label: rule.name, adapter: { active: false } });
    expect(new UserSettingsService(config, reloaded).snapshot().visibleExtensions).toEqual([id]);
    expect(database.listEvents(10, id)).toEqual([expect.objectContaining({ id: outbound, client: id })]);
    reloaded.onModuleDestroy();
  });

  it('honors explicit mute, enriches local answers without posting history and subscribes only future events', () => {
    const { cards, database, ingestion, create } = createFixture();
    const { id } = create('events.jsonl', true);
    cards.savePreferences({ visibleExtensions: [] });
    const [old] = ingestion.ingest(event(id), ['apprise-webhook']);
    cards.savePreferences({ visibleExtensions: [id] });
    expect(ingestion.ingest(event(id), ['apprise-webhook'], '更新内容')).toEqual([old, false]);
    expect(database.getEvent(old, true)?.answer_text).toBe('更新内容');
    expect(database.getDeliveriesForEvent(old)).toEqual([]);
    const [next] = ingestion.ingest(event(id, 'new'), ['apprise-webhook']);
    expect(database.getDeliveriesForEvent(next)).toHaveLength(1);
  });

  it('rejects reserved sources and client aliases on HTTP endpoints', () => {
    const { create, events, database } = createFixture();
    const { id } = create('a.jsonl', true);
    expect(() => events.ingest({ source: 'custom-session', client: 'codex-cli' })).toThrow('reserved');
    expect(() => events.ingest({ source: 'codex', client: id.replace('custom-', 'CUSTOM_') })).toThrow('reserved');
    expect(() => events.testNotification({ client: id })).toThrow('built-in');
    expect(database.stats().events).toBe(0);
  });

  it('accepts verified Codex CLI file events without PATH or process detection', () => {
    const { settings, database, ingestion } = createFixture();
    const [id] = ingestion.ingest({
      ...event('codex-cli'), source: 'codex-session', source_event_id: 'session:turn:completed', kind: 'task_complete',
      metadata: { thread_id: 'session', turn_id: 'turn' },
    }, ['apprise-webhook']);
    expect(settings.snapshot().monitorVerification['codex-cli']?.verificationSource).toBe('codex-session');
    expect(database.getDeliveriesForEvent(id)).toHaveLength(1);
  });
});
