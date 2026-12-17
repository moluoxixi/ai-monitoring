import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { AppConfigService } from '../config/app-config.service';
import { DatabaseService } from '../database/database.service';
import { APPRISE_PLATFORMS, apprisePlatform, normalizePlatformValues, type ApprisePlatformDefinition } from './apprise-platforms';
import { DeliveryOutcomeUnknownError, type BindingStartResult, type BindingWaitResult, type ChannelProvider, type ChannelStatus } from './channel-provider';
import { APPRISE_WEBHOOK } from './supported-channels';
import { sendWebhook, wecomParts } from './webhook-delivery';

interface AppriseChannelDocument {
  version: 1;
  channels: Record<string, { values: Record<string, string> }>;
}

@Injectable()
export class AppriseProvider implements ChannelProvider {
  readonly ids = APPRISE_PLATFORMS.map((item) => item.id);

  constructor(
    private readonly config: AppConfigService,
    private readonly database: DatabaseService,
  ) {}

  availableChannels(): string[] {
    const document = this.loadDocument();
    if (!document) return [];
    return APPRISE_PLATFORMS.filter((item) => this.configuredValues(document, item)).map((item) => item.id);
  }

  async status(): Promise<ChannelStatus[]> {
    const document = this.loadDocument();
    return APPRISE_PLATFORMS.map((definition) => {
      const bound = Boolean(document && this.configuredValues(document, definition));
      const invalid = !bound && Boolean(document && Object.hasOwn(document.channels, definition.id));
      return {
        id: definition.id,
        label: definition.label,
        bound,
        error: !document || invalid,
        bindingMode: 'credential' as const,
        message: !document ? 'Webhook 本地配置文件损坏或不可读，请检查格式和权限' : invalid ? '本地绑定配置无效，请重新绑定' : undefined,
      };
    });
  }

  async startBinding(channel: string): Promise<BindingStartResult> {
    const { message, helpUrl, form } = apprisePlatform(channel);
    return { mode: 'credential', message, helpUrl, form };
  }

  async bindCredential(channel: string, credential: string | Record<string, unknown>): Promise<BindingWaitResult> {
    const definition = apprisePlatform(channel);
    if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
      throw new BadRequestException('通道配置格式无效');
    }
    const values = normalizePlatformValues(definition, credential);
    this.replaceBinding(definition, values);
    return { state: 'bound', connected: false, bound: true, message: `${definition.label}绑定已保存，实际投递尚未验证` };
  }

  async unbind(channel: string): Promise<boolean> {
    return this.replaceBinding(apprisePlatform(channel));
  }

  async send(channel: string, message: string): Promise<void> {
    const definition = apprisePlatform(channel);
    const document = this.loadDocument();
    const values = document && this.configuredValues(document, definition);
    if (!values) throw new Error(`${definition.label}未绑定或本地配置无效`);
    const url = definition.buildUrl(values);
    if (channel === APPRISE_WEBHOOK) {
      return sendWebhook(url, message, { wecom: false, method: values.method!, bearerToken: values.bearerToken });
    }

    let delivered = false;
    for (const part of wecomParts(message)) {
      if (delivered) {
        const latest = this.loadDocument();
        const current = latest && this.configuredValues(latest, definition);
        if (!current || definition.buildUrl(current) !== url) {
          throw new DeliveryOutcomeUnknownError('企业微信绑定已更改，已停止发送剩余内容');
        }
      }
      try {
        await sendWebhook(url, part, { wecom: true });
        delivered = true;
      } catch (error) {
        if (delivered) throw new DeliveryOutcomeUnknownError('企业微信通知仅部分送达，已停止自动重试');
        throw error;
      }
    }
  }

  private configuredValues(document: AppriseChannelDocument, definition: ApprisePlatformDefinition): Record<string, string> | null {
    const values = document.channels[definition.id]?.values;
    if (!values || typeof values !== 'object' || Array.isArray(values)) return null;
    try {
      return normalizePlatformValues(definition, values);
    } catch {
      return null;
    }
  }

  private loadDocument(): AppriseChannelDocument | null {
    try {
      const payload = JSON.parse(readFileSync(this.config.appriseChannelsPath, 'utf8')) as Partial<AppriseChannelDocument>;
      if (payload.version !== 1 || !payload.channels || typeof payload.channels !== 'object' || Array.isArray(payload.channels)) {
        return null;
      }
      return payload as AppriseChannelDocument;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, channels: {} };
      return null;
    }
  }

  private replaceBinding(definition: ApprisePlatformDefinition, next?: Record<string, string>): boolean {
    const document = this.loadDocument();
    if (!document) throw new ServiceUnavailableException('Webhook 本地配置文件损坏或不可读，请检查格式和权限');
    const { id } = definition;
    const existed = Object.hasOwn(document.channels, id);
    if (!existed && !next) return false;
    const previous = this.configuredValues(document, definition);
    if (next) document.channels[id] = { values: next };
    else delete document.channels[id];

    const path = this.config.appriseChannelsPath;
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      chmodSync(temporary, 0o600);
      if (existed && (!previous || !next || definition.buildUrl(previous) !== definition.buildUrl(next)
          || previous.method !== next.method || previous.bearerToken !== next.bearerToken)) {
        this.database.cancelPendingChannelDeliveries(id);
      }
      renameSync(temporary, path);
    } catch {
      throw new ServiceUnavailableException('无法保存 Webhook 配置，请检查本地数据目录和权限');
    } finally {
      rmSync(temporary, { force: true });
    }
    return true;
  }
}
