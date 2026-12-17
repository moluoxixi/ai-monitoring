import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { AppriseProvider } from '../src/channels/apprise.provider';
import { ChannelsController } from '../src/channels/channels.controller';
import { ChannelsService } from '../src/channels/channels.service';
import type { OpenClawProvider } from '../src/channels/openclaw.provider';
import { sendWebhook } from '../src/channels/webhook-delivery';
import type { AppConfigService } from '../src/config/app-config.service';
import { DatabaseService } from '../src/database/database.service';
import { DeliveryWorkerService } from '../src/deliveries/delivery-worker.service';
import { EventIngestionService } from '../src/events/event-ingestion.service';
import { EventsController } from '../src/events/events.controller';
import { ExtensionsService } from '../src/extensions/extensions.service';
import type { UserSettingsService } from '../src/settings/user-settings.service';

vi.mock('../src/channels/webhook-delivery', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/channels/webhook-delivery')>(),
  sendWebhook: vi.fn(),
}));

it('routes test notifications through four independent outbox entries and revokes only the old recipient', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ai-monitor-4-channels-'));
  const config = {
    dbPath: join(root, 'monitor.db'), appriseChannelsPath: join(root, 'channels.json'),
    answerCaptureGraceMs: 0, retryBaseSeconds: 5, retryMaxSeconds: 3600, replyRouteTtlMs: 60_000,
  } as AppConfigService;
  const extensions = new ExtensionsService();
  const database = new DatabaseService(config, extensions);
  const ingestion = new EventIngestionService(database, config, extensions, {} as UserSettingsService);
  const openClaw = {
    ids: ['openclaw-qq', 'openclaw-weixin'],
    availableChannels: () => ['openclaw-qq', 'openclaw-weixin'],
    status: vi.fn(async () => [
      { id: 'openclaw-qq', bound: true, gatewayReachable: true, connected: true, deliverable: true, error: false },
    ]),
    send: vi.fn(async (_channel: string, _message: string) => {}),
  };
  const channels = new ChannelsService(new AppriseProvider(config, database), openClaw as unknown as OpenClawProvider);
  const bindings = new ChannelsController(channels);
  const events = new EventsController(database, channels, extensions, ingestion);
  const worker = new DeliveryWorkerService(database, channels, config);
  try {
    vi.stubEnv('AIMONITOR_MANAGED_GATEWAY', '1');
    writeFileSync(config.appriseChannelsPath, JSON.stringify({ version: 1, channels: {
      'apprise-feishu': { values: { token: 'retired' } },
    } }));
    await bindings.bindCredential('apprise-wecom', { values: { key: 'test-key' } });
    await bindings.bindCredential('apprise-webhook', { values: { url: 'https://example.invalid/hook' } });
    const test = events.testNotification({ client: 'codex-cli' });
    expect(test.channels).toEqual(['openclaw-weixin', 'openclaw-qq', 'apprise-wecom', 'apprise-webhook']);
    expect(database.getDeliveriesForEvent(test.event_id)).toHaveLength(4);
    vi.mocked(sendWebhook).mockImplementation(async (_url, _message, options) => {
      if (options.wecom) throw new Error('rejected');
    });
    worker.processOnce();
    await vi.waitFor(() => {
      const rows = database.getDeliveriesForEvent(test.event_id);
      expect(rows.find(row => row.channel === 'openclaw-qq')).toMatchObject({ state: 'pending', attempts: 0 });
      expect(rows.filter(row => row.state === 'sent')).toHaveLength(2);
    });
    await channels.status();
    worker.processOnce();
    await vi.waitFor(() => {
      const deliveries = database.getDeliveriesForEvent(test.event_id);
      expect(Object.fromEntries(deliveries.map((row) => [row.channel, row.state]))).toEqual({
        'openclaw-weixin': 'sent', 'openclaw-qq': 'sent', 'apprise-wecom': 'retrying', 'apprise-webhook': 'sent',
      });
    });
    const messages = [...openClaw.send.mock.calls, ...vi.mocked(sendWebhook).mock.calls].map(([, text]) => text);
    expect(messages).toHaveLength(4);
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).toContain(`[任务ID:${test.event_id}]`);
    expect(messages[0]).not.toContain('AI-MONITOR-REPLY');
    await bindings.bindCredential('apprise-wecom', { values: { key: 'new-key' } });
    const deliveries = database.getDeliveriesForEvent(test.event_id);
    const replaced = deliveries.find(row => row.channel === 'apprise-wecom')!;
    expect(replaced).toMatchObject({ state: 'archived' });
    expect(database.retryDelivery(replaced.id)).toBe(false);
    expect(deliveries.filter(row => row.state === 'sent')).toHaveLength(3);
  } finally {
    vi.unstubAllEnvs();
    await worker.onModuleDestroy();
    ingestion.onModuleDestroy();
    database.onModuleDestroy();
    extensions.onModuleDestroy();
    rmSync(root, { recursive: true, force: true });
  }
});
