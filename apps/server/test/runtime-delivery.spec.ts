import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Sqlite from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeliveryOutcomeUnknownError, GatewayNotReadyError } from '../src/channels/channel-provider';
import { ChannelsService } from '../src/channels/channels.service';
import { OPENCLAW_QQ, OPENCLAW_WEIXIN } from '../src/channels/supported-channels';
import type { AppConfigService } from '../src/config/app-config.service';
import { DatabaseService, utcNow } from '../src/database/database.service';
import type { NormalizedEvent } from '../src/database/database.types';
import { DeliveryWorkerService } from '../src/deliveries/delivery-worker.service';
import { ExtensionsService } from '../src/extensions/extensions.service';

const event = (id: string): NormalizedEvent => ({
  source_event_id: id, source: 'codex-session', client: 'codex-cli', kind: 'task_complete',
  status: 'completed', title: 'done', message: id, metadata: { session_id: 'old-session', turn_id: id }, error_code: null,
});
const future = '2099-01-01T00:00:00+00:00';
const qqStatus = (connected: boolean) => [{
  id: OPENCLAW_QQ, bound: true, gatewayReachable: connected, connected,
  deliverable: connected, error: !connected, reconnecting: !connected,
}];

describe('runtime-only delivery', () => {
  let root: string;
  let db: DatabaseService;
  let config: AppConfigService;
  let extensions: ExtensionsService;
  let worker: DeliveryWorkerService | undefined;
  beforeEach(() => {
    vi.stubEnv('AIMONITOR_MANAGED_GATEWAY', '1');
    root = mkdtempSync(join(tmpdir(), 'ai-monitor-runtime-'));
    extensions = new ExtensionsService();
    config = { dbPath: join(root, 'db.sqlite'), replyRouteTtlMs: 60_000, retryMaxSeconds: 120,
      retryBaseSeconds: 1 } as AppConfigService;
    db = new DatabaseService(config, extensions);
  });
  afterEach(async () => {
    await worker?.onModuleDestroy();
    worker = undefined;
    db.onModuleDestroy();
    extensions.onModuleDestroy();
    rmSync(root, { recursive: true, force: true });
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('never revives the previous process queue, even with the same timestamp or an expired lease', () => {
    const [id] = db.insertEvent(event('before'), [OPENCLAW_QQ, OPENCLAW_WEIXIN, 'apprise-webhook']);
    const [claimed, retry] = db.claimDueDeliveries(utcNow(), 2);
    if (!claimed || !retry) throw new Error('expected two claims');
    db.markClaimedDelivery(retry.id, retry.lease_token!, { state: 'retrying', attempts: 9, nextAttemptAt: utcNow() });
    db.onModuleDestroy();
    const raw = new Sqlite(config.dbPath);
    try {
      raw.prepare('INSERT INTO deliveries (event_id,channel,next_attempt_at) VALUES (?, ?, ?)').run(id, 'pushplus', utcNow());
      const read = () => raw.prepare('SELECT * FROM deliveries WHERE event_id=? ORDER BY id').all(id);
      const original = read();
      db = new DatabaseService(config, extensions);
      expect(db.listEvents()[0]).toMatchObject({ id, live: false });
      expect(db.stats()).toMatchObject({ pending: 0, retrying: 0, claimed: 0, archived: 4 });
      expect(db.listDeliveries().map(item => item.state)).toEqual(Array(4).fill('archived'));
      expect(db.hasDueQq(future)).toBe(false);
      expect(db.claimDueDeliveries(future)).toEqual([]);
      expect(db.retryDelivery(retry.id)).toBe(false);
      expect(db.isClaimedDeliveryActive(claimed.id, claimed.lease_token!)).toBe(false);
      expect(db.renewClaimedDelivery(claimed.id, claimed.lease_token!, utcNow())).toBe(false);
      expect(db.markClaimedDelivery(claimed.id, claimed.lease_token!, {
        state: 'sent', attempts: 1, nextAttemptAt: utcNow(),
      })).toBe(false);
      db.releaseDeliveries(id);
      expect(db.cancelPendingChannelDeliveries(OPENCLAW_QQ)).toBe(0);
      expect(db.insertEvent(event('before'), ['apprise-wecom'])).toEqual([id, false, 0]);
      expect(read()).toEqual(original);
      const [current, inserted, queued] = db.insertEvent(event('after'), [OPENCLAW_QQ, 'pushplus']);
      expect([inserted, queued]).toEqual([true, 1]);
      expect(db.listEvents()[0]).toMatchObject({ id: current, live: true });
      expect(db.claimDueDeliveries(future).map(item => item.event_id)).toEqual([current]);
      expect(read()).toEqual(original);
    } finally {
      raw.close();
    }
  });

  it('defers four QQ jobs until the bound account is ready without blocking other channels', async () => {
    vi.useFakeTimers();
    const status = vi.fn().mockResolvedValueOnce(qqStatus(false)).mockResolvedValue(qqStatus(true));
    const send = vi.fn().mockResolvedValue(undefined);
    const channels = new ChannelsService(
      { ids: ['apprise-webhook'], send, status: async () => [] } as never,
      { ids: [OPENCLAW_QQ, OPENCLAW_WEIXIN], status, send } as never,
    );
    worker = new DeliveryWorkerService(db, channels, config);
    for (let i = 0; i < 4; i++) db.insertEvent(event('qq-' + i), [OPENCLAW_QQ]);
    db.insertEvent(event('other'), [OPENCLAW_WEIXIN, 'apprise-webhook']);
    worker.processOnce();
    await channels.status();
    await vi.advanceTimersByTimeAsync(2500);
    worker.processOnce();
    expect(db.stats()).toMatchObject({ sent: 2, pending: 4, retrying: 0, claimed: 0 });
    expect(send.mock.calls.map(([id]) => id)).toEqual([OPENCLAW_WEIXIN, 'apprise-webhook']);
    expect(status).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    worker.processOnce();
    await channels.status();
    expect(status).toHaveBeenCalledTimes(2);
    expect(db.listDeliveries().filter(row => row.channel === OPENCLAW_QQ).every(row => row.attempts === 0)).toBe(true);
    worker.processOnce();
    await vi.advanceTimersByTimeAsync(100);
    worker.processOnce();
    expect(db.stats()).toMatchObject({ sent: 6, pending: 0 });
    const sent = send.mock.calls.filter(([channel]) => channel === OPENCLAW_QQ);
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map(([, message]) => message)).size).toBe(4);
  });

  it('preserves the last retry before a send and never retries an ambiguous outcome', async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockRejectedValueOnce(new GatewayNotReadyError('gateway closed (1006)'))
      .mockRejectedValueOnce(new DeliveryOutcomeUnknownError('missing receipt'));
    const channels = new ChannelsService({ ids: [], status: async () => [] } as never,
      { ids: [OPENCLAW_QQ], send, status: async () => qqStatus(true) } as never);
    worker = new DeliveryWorkerService(db, channels, config);
    db.insertEvent(event('last'), [OPENCLAW_QQ]);
    const [row] = db.claimDueDeliveries(utcNow());
    if (!row) throw new Error('expected a claim');
    db.markClaimedDelivery(row.id, row.lease_token!, { state: 'retrying', attempts: 9, nextAttemptAt: utcNow() });
    await channels.status();
    worker.processOnce();
    await vi.advanceTimersByTimeAsync(10);
    expect(db.listDeliveries()[0]).toMatchObject({ state: 'pending', attempts: 9 });
    await vi.advanceTimersByTimeAsync(3500);
    await channels.status();
    worker.processOnce();
    await vi.advanceTimersByTimeAsync(10);
    expect(db.listDeliveries()[0]).toMatchObject({ state: 'unconfirmed', attempts: 10 });
    expect(db.retryDelivery(row.id)).toBe(false);
    expect(db.claimDueDeliveries(future)).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
