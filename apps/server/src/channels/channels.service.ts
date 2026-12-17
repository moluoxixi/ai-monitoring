import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AppriseProvider } from './apprise.provider';
import type { BindingStartResult, BindingWaitResult, ChannelProvider, ChannelStatus } from './channel-provider';
import { OpenClawProvider } from './openclaw.provider';
import { GatewayNotReadyError } from './channel-provider';
import { isSupportedChannel, OPENCLAW_QQ, SUPPORTED_CHANNEL_IDS } from './supported-channels';

const PROBE_INTERVAL_MS = 30_000;
const RECONNECT_PROBE_MS = 3_000;
const SNAPSHOT_TTL_MS = 90_000;

@Injectable()
export class ChannelsService {
  private readonly providers: ChannelProvider[];
  private cache: { timestamp: number; value: ChannelStatus[] } | null = null;
  private pending: Promise<ChannelStatus[]> | null = null;

  constructor(
    apprise: AppriseProvider,
    openClaw: OpenClawProvider,
  ) {
    this.providers = [openClaw, apprise];
  }

  availableChannels(): string[] {
    const available = this.providers.flatMap((provider) => provider.availableChannels());
    return SUPPORTED_CHANNEL_IDS.filter((id) => available.includes(id));
  }

  deliveryChannels(): string[] {
    return this.availableChannels();
  }

  private probeInterval(): number {
    return this.cache?.value.some((item) => item.reconnecting) ? RECONNECT_PROBE_MS : PROBE_INTERVAL_MS;
  }

  /** The real channels.status RPC proves both authentication and availability of
   * the bound QQ account. Never wait for that subprocess inside a worker tick. */
  qqReady(): boolean {
    if (this.pending) return false;
    if (!this.cache || performance.now() - this.cache.timestamp >= this.probeInterval()) {
      void this.status().catch(() => undefined);
      return false;
    }
    const qq = this.cache.value.find((entry) => entry.id === OPENCLAW_QQ);
    return Boolean(qq?.bound && qq.gatewayReachable && qq.connected && qq.deliverable && !qq.error);
  }

  /** Keep aggregate dashboard reads independent of a slow or unreachable Gateway. */
  async snapshot(): Promise<ChannelStatus[]> {
    const cache = this.cache;
    const age = cache ? performance.now() - cache.timestamp : Infinity;
    if (age >= this.probeInterval() && !this.pending) {
      // Continue showing local bindings if a probe fails. The next read retries.
      void this.status().catch(() => undefined);
    }
    if (cache && age < SNAPSHOT_TTL_MS) return cache.value.map((item) => ({ ...item }));
    return this.readStatuses({ localOnly: true });
  }

  private async readStatuses(options?: { localOnly?: boolean }): Promise<ChannelStatus[]> {
    const statuses = (await Promise.all(this.providers.map((provider) => provider.status(options)))).flat();
    return SUPPORTED_CHANNEL_IDS.flatMap((id) => statuses.find((item) => item.id === id) ?? []);
  }

  async status(force = false): Promise<ChannelStatus[]> {
    if (force) this.invalidateStatus();
    if (this.cache && performance.now() - this.cache.timestamp < this.probeInterval()) {
      return this.cache.value.map((item) => ({ ...item }));
    }
    const request = this.pending ??= this.readStatuses();
    try {
      const value = await request;
      // A refresh or a binding change superseded this probe, including its response.
      if (request !== this.pending) return this.status();
      this.cache = { timestamp: performance.now(), value };
      return value.map((item) => ({ ...item }));
    } finally {
      if (this.pending === request) this.pending = null;
    }
  }

  private invalidateStatus(): void {
    this.cache = null;
    this.pending = null;
  }

  async send(channel: string, message: string): Promise<void> {
    const provider = this.provider(channel);
    try {
      await provider.send(channel, message);
    } catch (error) {
      if (error instanceof GatewayNotReadyError) this.invalidateStatus();
      throw error;
    }
  }

  async startBinding(channel: string, sessionId?: string): Promise<BindingStartResult> {
    const provider = this.provider(channel);
    if (!provider.startBinding) throw new BadRequestException('notification channel does not support account binding');
    return provider.startBinding(channel, sessionId);
  }

  async waitBinding(channel: string, sessionId?: string): Promise<BindingWaitResult> {
    const provider = this.provider(channel);
    if (!provider.waitBinding) throw new BadRequestException('notification channel does not support account binding');
    const result = await provider.waitBinding(channel, sessionId);
    if (result.bound) this.invalidateStatus();
    return result;
  }

  async bindCredential(channel: string, credential: string | Record<string, unknown>): Promise<BindingWaitResult> {
    const provider = this.provider(channel);
    if (!provider.bindCredential) throw new BadRequestException('notification channel does not support credential binding');
    const result = await provider.bindCredential(channel, credential);
    this.invalidateStatus();
    return result;
  }

  async cancelBinding(channel: string, sessionId?: string): Promise<void> {
    const provider = this.provider(channel);
    if (provider.cancelBinding) await provider.cancelBinding(channel, sessionId);
  }

  async unbind(channel: string): Promise<boolean> {
    const provider = this.provider(channel);
    if (!provider.unbind) throw new BadRequestException('notification channel does not support account binding');
    const removed = await provider.unbind(channel);
    this.invalidateStatus();
    return removed;
  }

  private provider(channel: string): ChannelProvider {
    if (!isSupportedChannel(channel)) throw new NotFoundException('unknown notification channel');
    const provider = this.providers.find((item) => item.ids.includes(channel));
    if (!provider) throw new NotFoundException('unknown notification channel');
    return provider;
  }
}
