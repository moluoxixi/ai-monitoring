import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AppriseProvider } from './apprise.provider';
import type { BindingStartResult, BindingWaitResult, ChannelProvider, ChannelStatus } from './channel-provider';
import { OpenClawProvider } from './openclaw.provider';
import { PushPlusProvider } from './pushplus.provider';

const PROBE_INTERVAL_MS = 30_000;
const SNAPSHOT_TTL_MS = 90_000;

@Injectable()
export class ChannelsService {
  private readonly providers: ChannelProvider[];
  private cache: { timestamp: number; value: ChannelStatus[] } | null = null;
  private pending: Promise<ChannelStatus[]> | null = null;

  constructor(
    apprise: AppriseProvider,
    pushPlus: PushPlusProvider,
    openClaw: OpenClawProvider,
  ) {
    this.providers = [pushPlus, openClaw, apprise];
  }

  availableChannels(): string[] {
    return this.providers.flatMap((provider) => provider.availableChannels());
  }

  deliveryChannels(): string[] {
    return this.availableChannels();
  }

  /** Keep aggregate dashboard reads independent of a slow or unreachable Gateway. */
  async snapshot(): Promise<ChannelStatus[]> {
    const cache = this.cache;
    const age = cache ? performance.now() - cache.timestamp : Infinity;
    if (age >= PROBE_INTERVAL_MS && !this.pending) {
      // Continue showing local bindings if a probe fails. The next read retries.
      void this.status().catch(() => undefined);
    }
    if (cache && age < SNAPSHOT_TTL_MS) return cache.value.map((item) => ({ ...item }));
    return (await Promise.all(this.providers.map((provider) => provider.status({ localOnly: true })))).flat();
  }

  async status(force = false): Promise<ChannelStatus[]> {
    if (force) this.invalidateStatus();
    if (this.cache && performance.now() - this.cache.timestamp < PROBE_INTERVAL_MS) {
      return this.cache.value.map((item) => ({ ...item }));
    }
    const request = this.pending ??= Promise.all(this.providers.map((provider) => provider.status()))
      .then((results) => results.flat());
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
    await provider.send(channel, message);
  }

  async startBinding(channel: string, sessionId?: string): Promise<BindingStartResult> {
    const provider = this.provider(channel);
    if (!provider.startBinding) throw new BadRequestException('notification channel does not support account binding');
    this.invalidateStatus();
    return provider.startBinding(channel, sessionId);
  }

  async waitBinding(channel: string, sessionId?: string): Promise<BindingWaitResult> {
    const provider = this.provider(channel);
    if (!provider.waitBinding) throw new BadRequestException('notification channel does not support account binding');
    const result = await provider.waitBinding(channel, sessionId);
    if (result.state !== 'pending' && result.state !== 'awaiting_context') this.invalidateStatus();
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
    this.invalidateStatus();
  }

  async unbind(channel: string): Promise<boolean> {
    const provider = this.provider(channel);
    if (!provider.unbind) throw new BadRequestException('notification channel does not support account binding');
    const removed = await provider.unbind(channel);
    this.invalidateStatus();
    return removed;
  }

  private provider(channel: string): ChannelProvider {
    const provider = this.providers.find((item) => item.ids.includes(channel));
    if (!provider) throw new NotFoundException('unknown notification channel');
    return provider;
  }
}
