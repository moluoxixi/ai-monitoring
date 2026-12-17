import { describe, expect, it, vi } from 'vitest';
import { ChannelsService } from '../src/channels/channels.service';
import { ChannelsController } from '../src/channels/channels.controller';
import type { ChannelProvider, ChannelStatus } from '../src/channels/channel-provider';
import type { AppriseProvider } from '../src/channels/apprise.provider';
import type { OpenClawProvider } from '../src/channels/openclaw.provider';

const provider = (ids: string[], available = ids): ChannelProvider => ({
  ids,
  availableChannels: () => available,
  status: vi.fn(async () => []),
  send: vi.fn(async () => undefined),
});

describe('ChannelsService', () => {
  const channels = (openClaw: ChannelProvider): ChannelsService => new ChannelsService(
    provider([]) as unknown as AppriseProvider,
    openClaw as unknown as OpenClawProvider,
  );

  const item: ChannelStatus = {
    id: 'openclaw-qq', label: 'QQ 机器人', bindingMode: 'qr', bound: true, error: false,
  };

  it('returns local bindings immediately and shares one probe with the channels endpoint', async () => {
    const openClaw = provider([item.id]);
    const service = channels(openClaw);
    let resume!: (connected: boolean) => void;
    const probe = vi.fn(() => new Promise<ChannelStatus[]>((resolve) => {
      resume = (connected) => resolve([{ ...item, connected, deliverable: connected }]);
    }));
    openClaw.status = async (options) => options?.localOnly ? [item] : probe();
    vi.useFakeTimers();
    try {
      const cold = await service.snapshot();
      expect(cold).toEqual([item]);
      const waiting = service.status();
      expect(await service.snapshot()).toEqual(cold);
      expect(probe).toHaveBeenCalledOnce();
      resume(true);
      const online = await waiting;
      expect(online[0]?.connected).toBe(true);
      expect(await service.snapshot()).toEqual(online);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await service.snapshot()).toEqual(online);
      expect(probe).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await service.snapshot()).toEqual(cold);
      const refreshed = service.status();
      resume(false);
      expect((await refreshed)[0]?.connected).toBe(false);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares in-flight probes and does not return or recache stale state after unbinding', async () => {
    const openClaw = provider([item.id]);
    const service = channels(openClaw);
    let resume!: () => void;
    openClaw.unbind = vi.fn(async () => true);
    vi.mocked(openClaw.status)
      .mockImplementationOnce(() => new Promise((resolve) => { resume = () => resolve([item]); }))
      .mockResolvedValue([{ ...item, bound: false }]);
    const first = service.status();
    const second = service.status();
    expect(openClaw.status).toHaveBeenCalledOnce();
    await service.unbind(item.id);
    const fresh = await service.status();
    resume();
    expect(await first).toEqual(fresh);
    expect(await second).toEqual(fresh);
    fresh[0]!.bound = true;
    expect((await service.status())[0]?.bound).toBe(false);
    expect(openClaw.status).toHaveBeenCalledTimes(2);
  });

  it('refreshes explicitly and forwards only the selected QR session to wait and cancel', async () => {
    const openClaw = provider([item.id]);
    const controller = new ChannelsController(channels(openClaw));
    const id = 'a'.repeat(32);
    openClaw.startBinding = vi.fn(async () => ({ mode: 'qr' as const, sessionId: id, qrUrl: 'test', message: 'test' }));
    openClaw.waitBinding = vi.fn(async () => ({ state: 'pending' as const, bound: false, connected: false, message: 'pending' }));
    openClaw.cancelBinding = vi.fn(async () => undefined);
    await controller.getChannels();
    await controller.getChannels();
    await controller.getChannels('true');
    expect(openClaw.status).toHaveBeenCalledTimes(2);
    await controller.startBinding(item.id, id);
    await controller.waitBinding(item.id, id);
    await controller.cancelBinding(item.id, id);
    expect(openClaw.startBinding).toHaveBeenCalledWith(item.id, id);
    expect(openClaw.waitBinding).toHaveBeenCalledWith(item.id, id);
    expect(openClaw.cancelBinding).toHaveBeenCalledWith(item.id, id);
    await controller.getChannels();
    expect(openClaw.status).toHaveBeenCalledTimes(2);
  });

  it('keeps only the four supported IDs across local snapshots, full status, routing and delivery', async () => {
    const retired = ['pushplus', 'channel-1', 'apprise-feishu'];
    const expected = ['openclaw-weixin', 'openclaw-qq', 'apprise-wecom', 'apprise-webhook'];
    const apprise = provider(['apprise-wecom', 'apprise-webhook', ...retired]);
    const openClaw = provider(['openclaw-qq', 'openclaw-weixin']);
    for (const adapter of [openClaw, apprise]) {
      vi.mocked(adapter.status).mockResolvedValue(adapter.ids.map((id) => ({ ...item, id })));
    }
    const service = new ChannelsService(apprise as AppriseProvider, openClaw as OpenClawProvider);
    const controller = new ChannelsController(service);
    expect((await service.snapshot()).map(({ id }) => id)).toEqual(expected);
    expect((await controller.getChannels()).map(({ id }) => id)).toEqual(expected);
    expect(service.availableChannels()).toEqual(expected);
    expect(service.deliveryChannels()).toEqual(expected);
    for (const id of retired) {
      await expect(controller.startBinding(id)).rejects.toMatchObject({ status: 404 });
      await expect(controller.waitBinding(id)).rejects.toMatchObject({ status: 404 });
      await expect(controller.cancelBinding(id)).rejects.toMatchObject({ status: 404 });
      await expect(controller.bindCredential(id, { values: {} })).rejects.toMatchObject({ status: 404 });
      await expect(controller.unbind(id)).rejects.toMatchObject({ status: 404 });
      await expect(service.send(id, 'test')).rejects.toMatchObject({ status: 404 });
    }
    const message = '(Codex CLI) 任务已完成\n\n[任务ID:42]\n\n任务结果';
    for (const channel of expected) await service.send(channel, message);
    expect(vi.mocked(openClaw.send).mock.calls).toEqual(expected.slice(0, 2).map((id) => [id, message]));
    expect(vi.mocked(apprise.send).mock.calls).toEqual(expected.slice(2).map((id) => [id, message]));
  });
});
