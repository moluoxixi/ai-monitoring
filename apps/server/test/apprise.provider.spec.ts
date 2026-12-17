import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { Readable, Writable } from 'node:stream';
import type { AppConfigService } from '../src/config/app-config.service';
import type { DatabaseService } from '../src/database/database.service';
import { AppriseProvider } from '../src/channels/apprise.provider';
import { DeliveryOutcomeUnknownError } from '../src/channels/channel-provider';

// Never resolve or connect to the WeCom host. The fake records the exact HTTPS
// destination and body, including the UTF-8 payload and confirmation sequence.
vi.mock('node:https', () => ({ request: vi.fn() }));

const wecom = 'apprise-wecom';
const webhook = 'apprise-webhook';
const retired = { 'apprise-feishu': { values: { token: 'retired-secret' } } };
const key = 'test_KEY-123';
const message = '(Codex CLI) 任务完成\n\n[任务ID:42]\n\n测试内容 🚀';
const target = `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${key}`;
const hook = { url: 'https://example.invalid/hooks?secret=123', bearerToken: 'test-token' };

function mockResponses(...bodies: string[]) {
  const requests: { url: string; method: string; body: string }[] = [];
  vi.mocked(request).mockImplementation(((url: string, options: { method: string }, reply: (response: IncomingMessage) => void) => {
    const client = new Writable({
      write(chunk, _encoding, callback) {
        requests.push({ url, method: options.method, body: chunk.toString() });
        callback();
      },
    });
    client.on('finish', () => {
      const body = bodies.shift();
      if (body === undefined) client.destroy(new Error('connection lost after send ' + key));
      else reply(Object.assign(Readable.from([Buffer.from(body)]), { statusCode: 200 }) as IncomingMessage);
    });
    return client;
  }) as typeof request);
  return requests;
}

describe('Webhook bindings and delivery', () => {
  let root: string;
  let path: string;
  let provider: AppriseProvider;
  const cancelPendingChannelDeliveries = vi.fn();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ai-monitor-webhooks-'));
    path = join(root, 'apprise-channels.json');
    const config = { appriseChannelsPath: path, appriseUrls: ['wecombot://legacy-key'] } as unknown as AppConfigService;
    provider = new AppriseProvider(config, { cancelPendingChannelDeliveries } as unknown as DatabaseService);
  });

  afterEach(() => {
    vi.resetAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps valid v1 bindings, ignores legacy routes and never discloses saved values', async () => {
    writeFileSync(path, JSON.stringify({ version: 1, channels: { ...retired, [webhook]: { values: hook } } }));
    expect(provider.ids).toEqual([wecom, webhook]);
    expect(provider.availableChannels()).toEqual([webhook]);
    const result = await provider.bindCredential(wecom, { key });
    expect(result).toMatchObject({ bound: true, connected: false });
    expect(provider.availableChannels()).toEqual([wecom, webhook]);
    const statuses = await provider.status();
    expect(statuses.every((item) => item.bound && !item.error && item.bindingMode === 'credential')).toBe(true);
    const output = JSON.stringify([statuses, result, await provider.startBinding(wecom), await provider.startBinding(webhook)]);
    for (const secret of [hook.url, hook.bearerToken, key, 'retired-secret', 'legacy-key']) {
      expect(output).not.toContain(secret);
    }
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    await provider.unbind(webhook);
    expect(provider.availableChannels()).toEqual([wecom]);
    expect(JSON.parse(readFileSync(path, 'utf8')).channels).toEqual({ ...retired, [wecom]: { values: { key } } });
    expect(readdirSync(root)).toEqual(['apprise-channels.json']);
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['pushplus', 'channel-1', 'apprise-feishu'])('fails closed for retired %s even with local configuration', async (id) => {
    const original = JSON.stringify({ version: 1, channels: retired });
    writeFileSync(path, original);
    await expect(provider.bindCredential(id, {})).rejects.toThrow('未知');
    await expect(provider.startBinding(id)).rejects.toThrow('未知');
    await expect(provider.unbind(id)).rejects.toThrow('未知');
    await expect(provider.send(id, message)).rejects.toThrow('未知');
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(request).not.toHaveBeenCalled();
  });

  it('invalidates outstanding deliveries only for a replaced or removed destination', async () => {
    await provider.bindCredential(wecom, { key });
    await provider.bindCredential(webhook, hook);
    await provider.bindCredential(wecom, { key: target });
    await provider.bindCredential(webhook, { ...hook, method: 'POST' });
    expect(cancelPendingChannelDeliveries).not.toHaveBeenCalled();
    await provider.bindCredential(wecom, { key: 'other' });
    await provider.bindCredential(webhook, { ...hook, bearerToken: 'other' });
    expect(await provider.unbind(wecom)).toBe(true);
    expect(await provider.unbind(wecom)).toBe(false);
    expect(cancelPendingChannelDeliveries.mock.calls).toEqual([[wecom], [webhook], [wecom]]);
    expect(provider.availableChannels()).toEqual([webhook]);
  });

  it('does not overwrite invalid documents or a prior binding if revocation fails', async () => {
    await expect(provider.bindCredential(wecom, {})).rejects.toThrow('不能为空');
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, '{invalid');
    expect((await provider.status()).every((item) => item.error && !item.bound)).toBe(true);
    expect(provider.availableChannels()).toEqual([]);
    await expect(provider.bindCredential(wecom, { key })).rejects.toThrow('配置文件损坏');
    await expect(provider.unbind(webhook)).rejects.toThrow('配置文件损坏');
    expect(readFileSync(path, 'utf8')).toBe('{invalid');
    const original = JSON.stringify({ version: 1, channels: { [wecom]: { values: { key } }, [webhook]: { values: {} } } });
    writeFileSync(path, original);
    expect(provider.availableChannels()).toEqual([wecom]);
    cancelPendingChannelDeliveries.mockImplementationOnce(() => { throw new Error(key); });
    await expect(provider.bindCredential(wecom, { key: 'new' })).rejects.toThrow('无法保存');
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(readdirSync(root)).toEqual(['apprise-channels.json']);
  });

  it('sends complete WeCom text in UTF-8 parts, each with a successful receipt', async () => {
    const requests = mockResponses('{"errcode":0}', '{"errcode":0}');
    await provider.bindCredential(wecom, { key });
    const text = 'a'.repeat(2047) + '🚀' + message;
    await provider.send(wecom, text);
    expect(requests).toHaveLength(2);
    const parts = requests.map((entry) => {
      expect(entry).toMatchObject({ url: target, method: 'POST' });
      const payload = JSON.parse(entry.body);
      expect(payload.msgtype).toBe('text');
      expect(Buffer.byteLength(payload.text.content)).toBeLessThanOrEqual(2048);
      return payload.text.content;
    });
    expect(parts.join('')).toBe(text);
  });

  it('stops sending further text parts when the recipient changes during delivery', async () => {
    const requests = mockResponses('{"errcode":0}', '{"errcode":0}');
    await provider.bindCredential(wecom, { key });
    const sending = provider.send(wecom, '中'.repeat(700));
    await provider.bindCredential(wecom, { key: 'different' });
    await expect(sending).rejects.toThrow('绑定已更改');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(target);
  });

  it('distinguishes a rejected WeCom request from malformed, lost and partial receipts without exposing secrets', async () => {
    const rejected = JSON.stringify({ errcode: 93000, errmsg: key });
    mockResponses(rejected, key, '{"errcode":0}', rejected);
    await provider.bindCredential(wecom, { key });
    await expect(provider.send(wecom, message)).rejects.toMatchObject({ message: '企业微信机器人拒绝了通知，错误码 93000' });
    await expect(provider.send(wecom, message)).rejects.toBeInstanceOf(DeliveryOutcomeUnknownError);
    await expect(provider.send(wecom, '中'.repeat(700))).rejects.toThrow('部分送达');
    await expect(provider.send(wecom, message)).rejects.toMatchObject({ code: 'delivery_outcome_unknown', message: expect.not.stringContaining(key) });
  });

  it('uses the actual HTTP client on loopback only and never follows redirects or reflects errors', async () => {
    const captured: unknown[] = [];
    const server = createServer(async (req, res) => {
      req.setEncoding('utf8');
      let body = '';
      for await (const chunk of req) body += chunk;
      captured.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: JSON.parse(body) });
      if (req.url === '/redirect') res.writeHead(307, { Location: '/other' }).end(hook.bearerToken);
      else res.writeHead(204).end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing server address');
      const base = `http://127.0.0.1:${address.port}`;
      const path = '/hook?secret=1&tag=a&tag=b';
      for (const method of ['POST', 'PUT', 'DELETE', 'GET']) {
        await provider.bindCredential(webhook, { ...hook, method, url: base + path });
        await provider.send(webhook, message);
        expect(captured.at(-1)).toMatchObject({
          method, url: path, authorization: 'Bearer test-token', body: { title: '', body: message, message_type: 'info' },
        });
      }
      await provider.bindCredential(webhook, { url: base + '/redirect' });
      await expect(provider.send(webhook, message)).rejects.toMatchObject({ message: 'Webhook 请求失败，HTTP 307' });
      expect(captured).toHaveLength(5);
      expect(captured.at(-1)).toMatchObject({ authorization: undefined, method: 'POST', url: '/redirect' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
