import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfigService } from '../src/config/app-config.service';
import type { DatabaseService } from '../src/database/database.service';
import { OPENCLAW_QQ, OPENCLAW_WEIXIN, OpenClawProvider } from '../src/channels/openclaw.provider';
import { DeliveryOutcomeUnknownError, GatewayNotReadyError } from '../src/channels/channel-provider';
import { ProcessExecutionError } from '../src/channels/process-runner.service';
import type { ProcessRunnerService } from '../src/channels/process-runner.service';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}));

let connectorCallbacks: {
  onQrDisplayed?: (url: string) => void;
  onSuccess: (credentials: Array<{ appId: string; appSecret: string; userOpenid?: string }>) => void;
  onFailure: (error: Error) => void;
} | null = null;
let weixinCallbacks: {
  onQrDisplayed: (url: string) => void;
  onSuccess: (alreadyConnected?: boolean) => void;
  onFailure: (message: string) => void;
} | null = null;
const dispose = vi.fn();

const temporary: string[] = [];
const qqRoute = { provider: 'qqbot', target: 'qqbot:c2c:user-openid', account_id: 'default' };
const weixinRoute = { provider: OPENCLAW_WEIXIN, target: 'self@im.wechat', account_id: 'weixin-account' };
const firstId = 'a'.repeat(32);
const secondId = 'b'.repeat(32);
const credential = { appId: 'app-id', appSecret: 'app-secret', userOpenid: 'user-openid' };

afterEach(() => {
  connectorCallbacks = null;
  weixinCallbacks = null;
  dispose.mockClear();
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('OpenClawProvider binding', () => {
  let root: string;
  let config: AppConfigService;
  let run: ReturnType<typeof vi.fn>;
  let provider: OpenClawProvider;
  const cancelPendingChannelDeliveries = vi.fn();

  function saveBindings(bindings: Record<string, unknown>): void {
    writeFileSync(config.openClawBindingsPath, JSON.stringify({ version: 2, bindings }));
  }

  function weixinAccount(context = 'test-context', accountId = weixinRoute.account_id, savedAt = '2026-07-01T01:00:00Z'): void {
    const dir = join(root, OPENCLAW_WEIXIN);
    mkdirSync(join(dir, 'accounts'), { recursive: true });
    const index = join(dir, 'accounts.json');
    const ids: string[] = existsSync(index) ? JSON.parse(readFileSync(index, 'utf8')) : [];
    writeFileSync(index, JSON.stringify([...new Set([...ids, accountId])]));
    writeFileSync(join(dir, 'accounts', `${accountId}.json`), JSON.stringify({
      userId: weixinRoute.target, token: 'test-token', savedAt,
    }));
    writeFileSync(join(dir, 'accounts', `${accountId}.context-tokens.json`), JSON.stringify({ [weixinRoute.target]: context }));
  }

  beforeEach(() => {
    cancelPendingChannelDeliveries.mockReset();
    root = mkdtempSync(join(tmpdir(), 'ai-monitor-openclaw-'));
    temporary.push(root);
    vi.stubEnv('OPENCLAW_STATE_DIR', root);
    vi.stubEnv('OPENCLAW_GATEWAY_TOKEN', 'test-gateway-token');
    vi.stubEnv('AIMONITOR_OPENCLAW_CLI_PATH', '');
    config = {
      projectRoot: root,
      dataRoot: join(root, 'data'),
      openClawBindingsPath: join(root, 'bindings.json'),
    } as AppConfigService;
    run = vi.fn(async (_executable: string, args: string[]) => {
      if (args.includes('status')) return JSON.stringify({ gatewayReachable: true, channels: {} });
      return 'configuration updated';
    });
    provider = new OpenClawProvider(config, { run } as unknown as ProcessRunnerService, { cancelPendingChannelDeliveries } as unknown as DatabaseService);
    (provider as any).loadConnector = async () => (callbacks: typeof connectorCallbacks) => {
      connectorCallbacks = callbacks;
      callbacks?.onQrDisplayed?.('https://q.qq.com/example');
      return dispose;
    };
    (provider as any).launchWeixinLogin = async (callbacks: typeof weixinCallbacks) => {
      weixinCallbacks = callbacks;
      callbacks?.onQrDisplayed('https://weixin.qq.com/example');
      return dispose;
    };
  });

  afterEach(() => provider.onModuleDestroy());

  it('uses the official Weixin QR flow and persists only its outbound target', async () => {
    const started = await provider.startBinding(OPENCLAW_WEIXIN);
    expect(started).toMatchObject({ mode: 'qr', qrUrl: 'https://weixin.qq.com/example' });

    weixinAccount('');
    weixinCallbacks?.onSuccess();
    const pending = await provider.waitBinding(OPENCLAW_WEIXIN);
    expect(pending).toEqual({
      state: 'awaiting_context',
      connected: false,
      bound: false,
      message: '扫码已确认，请先在微信中给机器人发送任意一条消息以启用通知',
    });
    weixinAccount();
    const result = await provider.waitBinding(OPENCLAW_WEIXIN);

    expect(result).toEqual({ state: 'bound', connected: true, bound: true, message: '微信机器人绑定已保存' });
    expect(provider.availableChannels()).toContain(OPENCLAW_WEIXIN);
    const persisted = JSON.parse(readFileSync(config.openClawBindingsPath, 'utf8'));
    expect(persisted.bindings[OPENCLAW_WEIXIN]).toEqual({
      provider: OPENCLAW_WEIXIN, target: 'self@im.wechat', account_id: 'weixin-account',
    });
    expect(readFileSync(config.openClawBindingsPath, 'utf8')).not.toContain('token');
  });

  it('starts QQ QR login, persists the official result, and stores only the delivery binding', async () => {
    const started = await provider.startBinding(OPENCLAW_QQ);
    expect(started).toMatchObject({ mode: 'qr', qrUrl: 'https://q.qq.com/example' });

    connectorCallbacks?.onSuccess([{ appId: 'app-id', appSecret: 'app-secret', userOpenid: 'user-openid' }]);
    const result = await provider.waitBinding(OPENCLAW_QQ);

    expect(result).toEqual({ state: 'bound', connected: true, bound: true, message: 'QQ 机器人绑定已保存' });
    expect(provider.availableChannels()).toContain(OPENCLAW_QQ);
    const persisted = JSON.parse(readFileSync(config.openClawBindingsPath, 'utf8'));
    expect(persisted.version).toBe(2);
    expect(persisted.bindings[OPENCLAW_QQ]).toEqual({
      provider: 'qqbot', target: 'qqbot:c2c:user-openid', account_id: 'default',
    });
    expect(readFileSync(config.openClawBindingsPath, 'utf8')).not.toContain('app-secret');
    expect(run).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['config', 'set', '--batch-file']),
      expect.objectContaining({ redact: expect.arrayContaining(['app-secret', 'user-openid']) }),
    );
    expect(existsSync(join(root, 'data', 'openclaw-outbound'))).toBe(true);
  });

  it('ignores legacy recent-chat bindings', () => {
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 1,
      bindings: { [OPENCLAW_QQ]: { provider: 'qqbot', target: 'legacy', account_id: 'legacy' } },
    }));
    expect(provider.availableChannels()).not.toContain(OPENCLAW_QQ);
  });

  it('matches inbound QQ identity against the persisted outbound binding', () => {
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 2,
      bindings: { [OPENCLAW_QQ]: { provider: 'qqbot', target: 'qqbot:c2c:user-openid', account_id: 'default' } },
    }));

    expect(provider.matchesQqBinding('user-openid', 'default')).toBe(true);
    expect(provider.matchesQqBinding('another-user', 'default')).toBe(false);
    expect(provider.matchesQqBinding('user-openid', 'another-account')).toBe(false);
  });

  it('does not bind incomplete QR credentials', async () => {
    await provider.startBinding(OPENCLAW_QQ);
    connectorCallbacks?.onSuccess([{ appId: 'app-id', appSecret: 'app-secret' }]);
    const result = await provider.waitBinding(OPENCLAW_QQ);
    expect(result.connected).toBe(true);
    expect(result.bound).toBe(false);
    expect(provider.availableChannels()).not.toContain(OPENCLAW_QQ);
  });

  it('sends through the standard direct outbound command and requires a message id', async () => {
    weixinAccount();
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 2,
      bindings: { [OPENCLAW_WEIXIN]: { provider: OPENCLAW_WEIXIN, target: 'self@im.wechat', account_id: 'weixin-account' } },
    }));
    run.mockResolvedValueOnce(JSON.stringify({
      action: 'send', channel: OPENCLAW_WEIXIN, dryRun: false, messageId: 'message-1',
    }));

    await provider.send(OPENCLAW_WEIXIN, 'title\n\nbody');

    expect(run).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['message', 'send', '--channel', OPENCLAW_WEIXIN, '--message', 'title\n\nbody', '--json']),
      expect.objectContaining({ redact: expect.arrayContaining(['self@im.wechat', 'weixin-account']) }),
    );
  });

  it('defers a managed QQ gateway failure before cron run without scheduling a later announcement', async () => {
    vi.stubEnv('AIMONITOR_MANAGED_GATEWAY', '1');
    saveBindings({ [OPENCLAW_QQ]: qqRoute });
    run.mockRejectedValueOnce(new ProcessExecutionError('gateway closed (1006)'));
    await expect(provider.send(OPENCLAW_QQ, 'mock')).rejects.toBeInstanceOf(GatewayNotReadyError);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![1]).toEqual(expect.arrayContaining(['cron', 'add', '--disabled']));
  });

  it('recognizes QQ after reconnect even when the plugin retains the previous socket error', async () => {
    saveBindings({ [OPENCLAW_QQ]: qqRoute });
    const account = { accountId: 'default', running: true, lastError: '1006', lastConnectedAt: 123 };
    for (const connected of [false, true]) {
      run.mockResolvedValueOnce(JSON.stringify({ channelAccounts: { qqbot: [{ ...account, connected }] } }));
      expect((await provider.status())[0]).toMatchObject({ bound: true, connected, deliverable: connected, error: !connected });
    }
  });

  it('sends QQ through the running Gateway cron announcement path', async () => {
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 2,
      bindings: { [OPENCLAW_QQ]: { provider: 'qqbot', target: 'qqbot:c2c:user-openid', account_id: 'default' } },
    }));
    run.mockImplementation(async (_executable: string, args: string[]) => {
      if (args.includes('cron') && args.includes('add')) return JSON.stringify({ id: 'job-1' });
      if (args.includes('cron') && args.includes('run')) return 'completed';
      if (args.includes('cron') && args.includes('runs')) return JSON.stringify({
        entries: [{ jobId: 'job-1', status: 'ok', delivered: true, deliveryStatus: 'delivered' }],
      });
      return JSON.stringify({ ok: true });
    });

    await provider.send(OPENCLAW_QQ, 'title\n\nbody');

    expect(run).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['cron', 'add', '--announce', '--channel', 'qqbot', '--to', 'qqbot:c2c:user-openid', '--account', 'default']),
      expect.objectContaining({ redact: expect.arrayContaining(['qqbot:c2c:user-openid', 'default']) }),
    );
    expect(run).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['cron', 'run', 'job-1', '--wait']),
      expect.objectContaining({ redact: expect.arrayContaining(['qqbot:c2c:user-openid', 'default']) }),
    );
    const addCall = run.mock.calls.find(([, args]) => args.includes('cron') && args.includes('add'));
    expect(addCall).toBeDefined();
    if (!addCall) throw new Error('cron add was not called');
    const addArgs = addCall[1] as string[];
    const commandArgvIndex = addArgs.indexOf('--command-argv');
    const encodedCommandArgv = addArgs[commandArgvIndex + 1];
    expect(encodedCommandArgv).toBeTypeOf('string');
    if (!encodedCommandArgv) throw new Error('cron command argv was not provided');
    const commandArgv = JSON.parse(encodedCommandArgv) as string[];
    expect(commandArgv.slice(0, 3)).toEqual([
      process.execPath,
      join(root, 'scripts', 'openclaw-emit-notification.mjs'),
      join(root, 'data', 'openclaw-outbound'),
    ]);
    const messagePath = commandArgv[3];
    expect(messagePath).toMatch(/openclaw-outbound[\\/]notification-[\w-]+\.txt$/);
    if (!messagePath) throw new Error('notification payload path was not provided');
    expect(existsSync(messagePath)).toBe(false);
  });

  it('rejects QQ Gateway runs without a delivered result', async () => {
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 2,
      bindings: { [OPENCLAW_QQ]: { provider: 'qqbot', target: 'qqbot:c2c:user-openid', account_id: 'default' } },
    }));
    run.mockImplementation(async (_executable: string, args: string[]) => {
      if (args.includes('cron') && args.includes('add')) return JSON.stringify({ id: 'job-1' });
      if (args.includes('cron') && args.includes('runs')) return JSON.stringify({
        entries: [{ jobId: 'job-1', status: 'error', delivered: false, deliveryStatus: 'failed' }],
      });
      return 'completed';
    });

    await expect(provider.send(OPENCLAW_QQ, 'title\n\nbody')).rejects.toThrow('did not confirm');
  });

  it('does not classify a QQ execution timeout as retryable', async () => {
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 2,
      bindings: { [OPENCLAW_QQ]: { provider: 'qqbot', target: 'qqbot:c2c:user-openid', account_id: 'default' } },
    }));
    run.mockImplementation(async (_executable: string, args: string[]) => {
      if (args.includes('cron') && args.includes('add')) return JSON.stringify({ id: 'job-1' });
      if (args.includes('cron') && args.includes('run')) throw new ProcessExecutionError('gateway timed out after delivery');
      return JSON.stringify({ ok: true });
    });

    await expect(provider.send(OPENCLAW_QQ, 'title\n\nbody')).rejects.toBeInstanceOf(DeliveryOutcomeUnknownError);
  });

  it('does not classify an unreadable QQ history as retryable', async () => {
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 2,
      bindings: { [OPENCLAW_QQ]: { provider: 'qqbot', target: 'qqbot:c2c:user-openid', account_id: 'default' } },
    }));
    run.mockImplementation(async (_executable: string, args: string[]) => {
      if (args.includes('cron') && args.includes('add')) return JSON.stringify({ id: 'job-1' });
      if (args.includes('cron') && args.includes('run')) return 'completed';
      if (args.includes('cron') && args.includes('runs')) throw new ProcessExecutionError('history unavailable');
      return JSON.stringify({ ok: true });
    });

    await expect(provider.send(OPENCLAW_QQ, 'title\n\nbody')).rejects.toBeInstanceOf(DeliveryOutcomeUnknownError);
  });

  it('does not retry a QQ history entry that is still pending', async () => {
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 2,
      bindings: { [OPENCLAW_QQ]: { provider: 'qqbot', target: 'qqbot:c2c:user-openid', account_id: 'default' } },
    }));
    run.mockImplementation(async (_executable: string, args: string[]) => {
      if (args.includes('cron') && args.includes('add')) return JSON.stringify({ id: 'job-1' });
      if (args.includes('cron') && args.includes('runs')) return JSON.stringify({
        entries: [{ jobId: 'job-1', status: 'pending', delivered: false, deliveryStatus: 'pending' }],
      });
      return 'completed';
    });

    await expect(provider.send(OPENCLAW_QQ, 'title\n\nbody')).rejects.toBeInstanceOf(DeliveryOutcomeUnknownError);
  });

  it('rejects direct outbound responses without a message id', async () => {
    weixinAccount();
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 2,
      bindings: { [OPENCLAW_WEIXIN]: { provider: OPENCLAW_WEIXIN, target: 'self@im.wechat', account_id: 'weixin-account' } },
    }));
    run.mockResolvedValueOnce(JSON.stringify({ action: 'send', channel: OPENCLAW_WEIXIN, dryRun: false }));

    await expect(provider.send(OPENCLAW_WEIXIN, 'title\n\nbody')).rejects.toThrow('did not confirm');
  });

  it('does not repeat a Weixin send interrupted with partial output and no timeout message', async () => {
    weixinAccount();
    saveBindings({ [OPENCLAW_WEIXIN]: weixinRoute });
    run.mockRejectedValueOnce(new ProcessExecutionError('partial result', true));
    await expect(provider.send(OPENCLAW_WEIXIN, 'sample')).rejects.toBeInstanceOf(DeliveryOutcomeUnknownError);
  });

  it('explains when Weixin rejects an expired conversation context', async () => {
    weixinAccount();
    writeFileSync(config.openClawBindingsPath, JSON.stringify({
      version: 2,
      bindings: { [OPENCLAW_WEIXIN]: { provider: OPENCLAW_WEIXIN, target: 'self@im.wechat', account_id: 'weixin-account' } },
    }));
    run.mockRejectedValueOnce(new ProcessExecutionError('OutboundDeliveryError: sendMessage ret=-2 errmsg=prepare failed'));

    await expect(provider.send(OPENCLAW_WEIXIN, 'title\n\nbody'))
      .rejects.toThrow('微信会话不可用，请在微信中给机器人发送任意一条消息后重试');
  });

  it('never probes an unbound channel or guesses a connection in a local snapshot', async () => {
    for (const item of await provider.status()) expect(item).toMatchObject({ bound: false, error: false });
    saveBindings({ [OPENCLAW_QQ]: qqRoute });
    const [qq] = await provider.status({ localOnly: true });
    expect(qq).toMatchObject({ bound: true, error: false });
    expect(qq).not.toHaveProperty('connected');
    expect(qq).not.toHaveProperty('gatewayReachable');
    expect(qq).not.toHaveProperty('deliverable');
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    { gatewayReachable: false },
    { configOnly: true },
    { gatewayAuthUnavailable: true },
    { error: 'sensitive error detail' },
  ])('keeps an unbound Weixin route neutral on a config-only QQ probe %j', async (fallback) => {
    saveBindings({ [OPENCLAW_QQ]: qqRoute });
    run.mockResolvedValueOnce(JSON.stringify({
      ...fallback, channels: { qqbot: { connected: true }, [OPENCLAW_WEIXIN]: { lastError: 'sensitive' } },
    }));
    const statuses = await provider.status();
    expect(statuses[0]).toMatchObject({ bound: true, gatewayReachable: false, connected: false, deliverable: false, error: true });
    expect(statuses[1]).toMatchObject({ bound: false, connected: false, deliverable: false, error: false });
    expect(JSON.stringify(statuses)).not.toMatch(/sensitive|user-openid|test-gateway-token/);
    expect(provider.availableChannels()).toEqual([OPENCLAW_QQ]);
  });

  it('uses the bound account instead of the default summary or a sibling account', async () => {
    saveBindings({ [OPENCLAW_QQ]: qqRoute, [OPENCLAW_WEIXIN]: weixinRoute });
    weixinAccount();
    run.mockResolvedValueOnce(JSON.stringify({
      channels: { qqbot: { lastError: 'old' }, [OPENCLAW_WEIXIN]: { lastError: 'old' } },
      channelAccounts: {
        qqbot: [{ accountId: 'other', connected: false }, { accountId: 'default', connected: true, running: true, configured: true, healthState: 'healthy' }],
        [OPENCLAW_WEIXIN]: [{ accountId: 'other', lastError: 'old' }, { accountId: weixinRoute.account_id, running: true, configured: true }],
      },
    }));
    for (const item of await provider.status()) {
      expect(item).toMatchObject({ bound: true, error: false, gatewayReachable: true, connected: true, deliverable: true });
    }
    run.mockResolvedValueOnce(JSON.stringify({
      channels: { qqbot: { connected: true } },
      channelAccounts: { qqbot: [{ accountId: 'other', connected: true }] },
    }));
    expect((await provider.status())[0]).toMatchObject({ bound: true, connected: false, deliverable: false, error: true });
  });

  it('keeps direct Weixin delivery independent from the QQ Gateway, checking the local context', async () => {
    saveBindings({ [OPENCLAW_QQ]: qqRoute, [OPENCLAW_WEIXIN]: weixinRoute });
    weixinAccount();
    run.mockRejectedValueOnce(new Error('gateway secret'));
    expect((await provider.status())[1]).toMatchObject({ gatewayReachable: false, connected: false, deliverable: true, error: false });
    weixinAccount('');
    expect((await provider.status())[1]).toMatchObject({ bound: true, deliverable: false, error: true, message: expect.stringContaining('发送任意一条消息') });
    await expect(provider.send(OPENCLAW_WEIXIN, 'test')).rejects.toThrow('发送任意一条消息');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not mix targets between providers or overwrite corrupt local data', async () => {
    saveBindings({ [OPENCLAW_QQ]: weixinRoute });
    expect(provider.availableChannels()).toEqual([]);
    await expect(provider.send(OPENCLAW_QQ, 'test')).rejects.toThrow('not bound');
    writeFileSync(config.openClawBindingsPath, '{bad data');
    expect((await provider.status())[0]).toMatchObject({ error: true, bound: false });
    expect(provider.availableChannels()).toEqual([]);
    await expect(provider.unbind(OPENCLAW_QQ)).rejects.toThrow('invalid');
    expect(readFileSync(config.openClawBindingsPath, 'utf8')).toBe('{bad data');
    expect(run).not.toHaveBeenCalled();
  });

  it('forwards the Gateway environment without passing Monitor tokens or adding secrets to argv', async () => {
    vi.stubEnv('AIMONITOR_INGEST_TOKEN', 'test-ingest');
    vi.stubEnv('AIMONITOR_REPLY_TOKEN', 'test-reply');
    vi.stubEnv('OPENCLAW_GATEWAY_URL', 'ws://127.0.0.1:18789');
    saveBindings({ [OPENCLAW_QQ]: qqRoute });
    await provider.status();
    const [, args, options] = run.mock.calls[0]!;
    expect(args.join(' ')).not.toMatch(/test-gateway|test-ingest|test-reply/);
    expect(options.env).toMatchObject({ OPENCLAW_GATEWAY_TOKEN: 'test-gateway-token', OPENCLAW_GATEWAY_URL: 'ws://127.0.0.1:18789' });
    expect(options.env).not.toHaveProperty('AIMONITOR_INGEST_TOKEN');
    expect(options.env).not.toHaveProperty('AIMONITOR_REPLY_TOKEN');
  });

  it.each(['OPENCLAW_GATEWAY_PASSWORD', 'OPENCLAW_CONFIG_PATH', 'AIMONITOR_MANAGED_GATEWAY'])('does not import a registry token when %s is set', async (key) => {
    vi.stubEnv('OPENCLAW_GATEWAY_TOKEN', undefined);
    vi.stubEnv('OPENCLAW_GATEWAY_PASSWORD', undefined);
    vi.stubEnv('OPENCLAW_CONFIG_PATH', undefined);
    vi.stubEnv('AIMONITOR_MANAGED_GATEWAY', undefined);
    vi.stubEnv(key, '1');
    const fallback = vi.fn(async () => 'different-gateway');
    (provider as any).gatewayToken = fallback;
    saveBindings({ [OPENCLAW_QQ]: qqRoute });
    await provider.status();
    expect(fallback).not.toHaveBeenCalled();
    expect(run.mock.calls[0]![2].env.OPENCLAW_GATEWAY_TOKEN).toBeUndefined();
  });

  it('cancels one channel before its login starts and releases the delayed handle', async () => {
    const release = vi.fn();
    let ready!: () => void;
    (provider as any).launchWeixinLogin = () => new Promise((resolve) => { ready = () => resolve(release); });
    const start = provider.startBinding(OPENCLAW_WEIXIN, firstId);
    await provider.cancelBinding(OPENCLAW_WEIXIN, firstId);
    await provider.startBinding(OPENCLAW_QQ, secondId);
    ready();
    await expect(start).rejects.toThrow('已取消');
    expect(release).toHaveBeenCalledTimes(1);
    connectorCallbacks?.onSuccess([credential]);
    expect((await provider.waitBinding(OPENCLAW_QQ, secondId)).state).toBe('bound');
  });

  it('wakes pending polls on cancellation and ignores stale callbacks, waits and cancels', async () => {
    await provider.startBinding(OPENCLAW_QQ, firstId);
    const old = connectorCallbacks!;
    const wait = provider.waitBinding(OPENCLAW_QQ, firstId);
    await provider.startBinding(OPENCLAW_QQ, secondId);
    expect((await wait).state).toBe('cancelled');
    old.onSuccess([credential]);
    old.onFailure(new Error('old'));
    await provider.cancelBinding(OPENCLAW_QQ, firstId);
    await provider.cancelBinding(OPENCLAW_QQ);
    expect((await provider.waitBinding(OPENCLAW_QQ, firstId)).state).toBe('expired');
    connectorCallbacks?.onSuccess([credential]);
    const results = await Promise.all([provider.waitBinding(OPENCLAW_QQ, secondId), provider.waitBinding(OPENCLAW_QQ, secondId)]);
    expect(results.map((item) => item.state)).toEqual(['bound', 'bound']);
    expect(run).toHaveBeenCalledTimes(1);
    expect(cancelPendingChannelDeliveries).not.toHaveBeenCalled();
  });

  it('rejects a delayed start whose dialog closed before it arrived', async () => {
    await provider.cancelBinding(OPENCLAW_QQ, firstId);
    await provider.startBinding(OPENCLAW_QQ, secondId);
    await expect(provider.startBinding(OPENCLAW_QQ, firstId)).rejects.toThrow('会话已使用');
    connectorCallbacks?.onSuccess([credential]);
    expect((await provider.waitBinding(OPENCLAW_QQ, secondId)).state).toBe('bound');
  });

  it('expires startup even if the connector is still loading', async () => {
    vi.useFakeTimers();
    const launch = vi.fn();
    let loaded!: () => void;
    (provider as any).loadConnector = () => new Promise((resolve) => { loaded = () => resolve(launch); });
    const failed = expect(provider.startBinding(OPENCLAW_QQ, firstId)).rejects.toThrow('超时');
    await vi.advanceTimersByTimeAsync(15_000);
    await failed;
    loaded();
    expect((await provider.waitBinding(OPENCLAW_QQ, firstId)).state).toBe('expired');
    expect(launch).not.toHaveBeenCalled();
  });

  it('discards an old QQ config write that finishes after unbinding or a new scan', async () => {
    saveBindings({ [OPENCLAW_QQ]: qqRoute, [OPENCLAW_WEIXIN]: weixinRoute });
    let release!: () => void;
    run.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve('updated'); }));
    await provider.startBinding(OPENCLAW_QQ, firstId);
    connectorCallbacks?.onSuccess([{ ...credential, userOpenid: 'stale' }]);
    const first = provider.waitBinding(OPENCLAW_QQ, firstId);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(await provider.unbind(OPENCLAW_QQ)).toBe(true);
    await provider.startBinding(OPENCLAW_QQ, secondId);
    connectorCallbacks?.onSuccess([{ ...credential, userOpenid: 'new' }]);
    const second = provider.waitBinding(OPENCLAW_QQ, secondId);
    expect(run).toHaveBeenCalledOnce();
    release();
    expect((await first).state).toBe('cancelled');
    expect((await second).state).toBe('bound');
    expect(provider.matchesQqBinding('new', 'default')).toBe(true);
    expect(provider.availableChannels()).toEqual([OPENCLAW_QQ, OPENCLAW_WEIXIN]);
    expect(cancelPendingChannelDeliveries).toHaveBeenCalledExactlyOnceWith(OPENCLAW_QQ);
  });

  it('keeps the previous target on failed QR login and retires its queue only when replaced', async () => {
    saveBindings({ [OPENCLAW_QQ]: qqRoute });
    await provider.startBinding(OPENCLAW_QQ);
    connectorCallbacks?.onFailure(new Error('app-secret'));
    const result = await provider.waitBinding(OPENCLAW_QQ);
    expect(result.state).toBe('failed');
    expect(result.message).not.toContain('app-secret');
    expect(provider.matchesQqBinding('user-openid', 'default')).toBe(true);
    await provider.startBinding(OPENCLAW_QQ);
    connectorCallbacks?.onSuccess([credential]);
    await provider.waitBinding(OPENCLAW_QQ);
    expect(cancelPendingChannelDeliveries).not.toHaveBeenCalled();
    await provider.startBinding(OPENCLAW_QQ);
    connectorCallbacks?.onSuccess([{ ...credential, userOpenid: 'new' }]);
    await provider.waitBinding(OPENCLAW_QQ);
    expect(cancelPendingChannelDeliveries).toHaveBeenCalledExactlyOnceWith(OPENCLAW_QQ);
  });

  it('times out abandoned scans, reports a terminal state, and ignores late success', async () => {
    vi.useFakeTimers();
    await provider.startBinding(OPENCLAW_QQ);
    const wait = provider.waitBinding(OPENCLAW_QQ);
    await vi.advanceTimersByTimeAsync(25_000);
    expect((await wait).state).toBe('pending');
    connectorCallbacks?.onQrDisplayed?.('https://q.qq.com/refreshed');
    expect((await provider.waitBinding(OPENCLAW_QQ)).qrUrl).toBe('https://q.qq.com/refreshed');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    connectorCallbacks?.onSuccess([credential]);
    expect((await provider.waitBinding(OPENCLAW_QQ)).state).toBe('expired');
    expect(dispose).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it('requires a fresh context for a confirmed existing Weixin account and leaves plugin state on unbind', async () => {
    weixinAccount('old-context');
    await provider.startBinding(OPENCLAW_WEIXIN);
    weixinCallbacks?.onSuccess(true);
    expect((await provider.waitBinding(OPENCLAW_WEIXIN)).state).toBe('awaiting_context');
    weixinAccount('new-context');
    expect((await provider.waitBinding(OPENCLAW_WEIXIN)).state).toBe('bound');
    await provider.unbind(OPENCLAW_WEIXIN);
    expect(provider.availableChannels()).toEqual([]);
    expect(cancelPendingChannelDeliveries).toHaveBeenCalledExactlyOnceWith(OPENCLAW_WEIXIN);
    expect(readFileSync(join(root, OPENCLAW_WEIXIN, 'accounts', 'weixin-account.json'), 'utf8')).toContain('test-token');
    expect(run).not.toHaveBeenCalled();
  });

  it('does not choose a stale or ambiguous Weixin account when the login exits successfully', async () => {
    weixinAccount();
    await provider.startBinding(OPENCLAW_WEIXIN);
    weixinCallbacks?.onSuccess();
    expect((await provider.waitBinding(OPENCLAW_WEIXIN)).state).toBe('failed');
    weixinAccount('second-context', 'second');
    await provider.startBinding(OPENCLAW_WEIXIN);
    weixinCallbacks?.onSuccess(true);
    expect((await provider.waitBinding(OPENCLAW_WEIXIN)).state).toBe('failed');
    expect(provider.availableChannels()).toEqual([]);
  });

  it('pins the Weixin account while waiting for the first inbound message', async () => {
    await provider.startBinding(OPENCLAW_WEIXIN);
    weixinAccount('');
    weixinCallbacks?.onSuccess();
    weixinAccount('other', 'other', '2026-07-02T01:00:00Z');
    expect((await provider.waitBinding(OPENCLAW_WEIXIN)).state).toBe('awaiting_context');
    weixinAccount('new', weixinRoute.account_id, '2026-07-03T01:00:00Z');
    expect((await provider.waitBinding(OPENCLAW_WEIXIN)).state).toBe('failed');
    expect(provider.availableChannels()).toEqual([]);
  });

  it('parses a split official QR line and releases an interactive login without collecting digits', async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(), exitCode: null, signalCode: null,
    });
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
    provider = new OpenClawProvider(config, { run } as unknown as ProcessRunnerService, { cancelPendingChannelDeliveries } as unknown as DatabaseService);
    const start = provider.startBinding(OPENCLAW_WEIXIN);
    await vi.waitFor(() => expect(child.stdout.listenerCount('data')).toBe(1));
    const label = Buffer.from('若二维码未能显示或无法使用，你可以访问以下链接以继续：\nhttps://weixin.qq.com/');
    child.stdout.write(label.subarray(0, 2));
    child.stdout.write(label.subarray(2));
    child.stderr.write('unrelated\n');
    await Promise.resolve();
    child.stdout.write('example\n');
    expect(await start).toMatchObject({ qrUrl: 'https://weixin.qq.com/example' });
    const refreshed = provider.waitBinding(OPENCLAW_WEIXIN);
    child.stderr.write('二维码链接: https://weixin.qq.com/updated\n');
    child.stdout.write('正在等待操作...\n');
    expect(await refreshed).toMatchObject({ state: 'pending', qrUrl: 'https://weixin.qq.com/updated' });
    const wait = provider.waitBinding(OPENCLAW_WEIXIN);
    child.stdout.write('输入手机微信显示的数字，以继续连接：');
    expect(await wait).toMatchObject({ state: 'failed', message: expect.stringContaining('额外验证') });
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('verifies the exact Gateway job and run before accepting delivery', async () => {
    saveBindings({ [OPENCLAW_QQ]: qqRoute });
    run.mockResolvedValueOnce(JSON.stringify({ created: true, job: { id: 'job-1' } }))
      .mockResolvedValueOnce(JSON.stringify({ ok: true, runId: 'run-1', completed: true }))
      .mockResolvedValueOnce(JSON.stringify({
        entries: [{ jobId: 'job-1', runId: 'run-2', status: 'ok', delivered: true, deliveryStatus: 'delivered' }],
      }));
    await expect(provider.send(OPENCLAW_QQ, 'test')).rejects.toBeInstanceOf(DeliveryOutcomeUnknownError);
    expect(run.mock.calls[2]![1]).toEqual(expect.arrayContaining(['runs', '--run-id', 'run-1']));
  });

  it('distinguishes a confirmed non-delivery from an unknown run when the CLI exits nonzero', async () => {
    saveBindings({ [OPENCLAW_QQ]: qqRoute });
    run.mockResolvedValueOnce(JSON.stringify({ id: 'job-1' }))
      .mockRejectedValueOnce(new ProcessExecutionError('run failed'))
      .mockResolvedValueOnce(JSON.stringify({
        entries: [{ jobId: 'job-1', status: 'error', delivered: false, deliveryStatus: 'not-delivered' }],
      }));
    await expect(provider.send(OPENCLAW_QQ, 'test')).rejects.toThrow('did not confirm');
  });

  it('rejects dry runs and acknowledgements from a different direct channel', async () => {
    saveBindings({ [OPENCLAW_WEIXIN]: weixinRoute });
    weixinAccount();
    for (const overrides of [{ channel: 'qqbot' }, { dryRun: true }, { messageId: ' ' }]) {
      run.mockResolvedValueOnce(JSON.stringify({ action: 'send', channel: OPENCLAW_WEIXIN, messageId: 'test', dryRun: false, ...overrides }));
      await expect(provider.send(OPENCLAW_WEIXIN, 'test')).rejects.toBeInstanceOf(DeliveryOutcomeUnknownError);
    }
  });
});
