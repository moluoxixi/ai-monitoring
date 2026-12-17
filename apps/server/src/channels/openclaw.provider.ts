import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { QrConnectCredentials, startQrConnect as StartQrConnect } from '@tencent-connect/qqbot-connector';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AppConfigService } from '../config/app-config.service';
import { DatabaseService } from '../database/database.service';
import type {
  BindingStartResult,
  BindingWaitResult,
  ChannelProvider,
  ChannelStatus,
} from './channel-provider';
import { DeliveryOutcomeUnknownError, GatewayNotReadyError } from './channel-provider';
import { ProcessExecutionError, ProcessRunnerService } from './process-runner.service';

import { OPENCLAW_QQ, OPENCLAW_WEIXIN } from './supported-channels';
export { OPENCLAW_QQ, OPENCLAW_WEIXIN };

interface Binding {
  provider: string;
  target: string;
  account_id: string;
}

type Bindings = Record<string, Binding>;

interface WeixinAccount {
  accountId: string;
  target: string;
  savedAt: string;
  contextDigest?: string;
}

interface QrSession {
  id: string;
  legacy: boolean;
  qrUrl: string;
  displayedUrl?: string;
  confirmed: boolean;
  credentials?: QrConnectCredentials[];
  previousAccounts?: WeixinAccount[];
  weixinAccount?: WeixinAccount;
  dispose?: () => void;
  expiry?: NodeJS.Timeout;
  waiters: Set<() => void>;
  persisting?: Promise<BindingWaitResult>;
  result?: BindingWaitResult;
}

const QR_LIFETIME_MS = 5 * 60_000;
const SESSION_ID = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const ACCOUNT_ID = /^[a-z0-9_][a-z0-9_.@-]*$/i;

@Injectable()
export class OpenClawProvider implements ChannelProvider {
  readonly ids = [OPENCLAW_QQ, OPENCLAW_WEIXIN] as const;
  private readonly outboundDir: string;
  private readonly emitterPath: string;
  private readonly sessions = new Map<string, QrSession>();
  private readonly retiredSessions = new Map<string, number>();
  private qqWrite: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: AppConfigService,
    private readonly runner: ProcessRunnerService,
    private readonly database: DatabaseService,
  ) {
    const dataRoot = config.dataRoot || join(config.projectRoot, 'data');
    this.outboundDir = join(dataRoot, 'openclaw-outbound');
    this.emitterPath = join(config.projectRoot, 'scripts', 'openclaw-emit-notification.mjs');
  }

  availableChannels(): string[] {
    try {
      const bindings = this.loadBindings();
      // Outbox ingestion uses durable routes, independently of transient Gateway failures.
      return this.ids.filter((id) => this.validBinding(id, bindings[id]));
    } catch {
      return [];
    }
  }

  matchesQqBinding(senderId: string, accountId: string): boolean {
    const binding = this.loadBindings()[OPENCLAW_QQ];
    return this.validBinding(OPENCLAW_QQ, binding)
      && binding.target === `qqbot:c2c:${senderId}`
      && binding.account_id === accountId;
  }

  async status(options?: { localOnly?: boolean }): Promise<ChannelStatus[]> {
    let bindings: Bindings;
    try {
      bindings = this.loadBindings();
    } catch {
      return this.ids.map((id) => ({
        ...this.statusItem(id),
        error: true,
        message: '无法读取 OpenClaw 本地绑定文件，请检查文件格式和权限',
      }));
    }
    let payload: Record<string, unknown> | undefined;
    if (!options?.localOnly && this.ids.some((id) => this.validBinding(id, bindings[id]))) {
      try {
        payload = await this.runJson(['channels', 'status', '--json'], 15_000);
      } catch {
        // Runtime failure must never erase the local binding or expose CLI output.
        payload = { gatewayReachable: false };
      }
    }
    return this.ids.map((id) => this.statusItem(id, bindings[id], payload));
  }

  async startBinding(channel: string, sessionId?: string): Promise<BindingStartResult> {
    const weixin = channel === OPENCLAW_WEIXIN;
    if (!weixin && channel !== OPENCLAW_QQ) throw new BadRequestException('未知消息通道');
    const previous = this.sessions.get(channel);
    if (sessionId !== undefined) {
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) throw new BadRequestException('绑定会话标识无效，请重试');
      if (sessionId === previous?.id || this.retiredSessions.has(`${channel}:${sessionId}`)) {
        throw new BadRequestException('绑定会话已使用，请重新扫码');
      }
    }
    if (previous) {
      this.retireSession(channel, previous.id);
      this.cancelSession(previous);
    }
    const session: QrSession = {
      id: sessionId ?? randomUUID(),
      legacy: sessionId === undefined,
      qrUrl: '',
      confirmed: false,
      waiters: new Set(),
    };
    // Publish before the first await so a close or a newer start can cancel startup.
    this.sessions.set(channel, session);
    session.expiry = setTimeout(() => {
      this.finish(session, 'expired', '绑定会话已过期，请重新扫码');
    }, QR_LIFETIME_MS);
    session.expiry.unref();
    void this.launchQrSession(session, weixin).catch(() => {
      this.finish(session, 'failed', weixin ? '无法启动微信官方登录流程，请检查 OpenClaw 和微信插件' : '无法启动 QQ 扫码登录，请重试');
    });
    if (!session.result && !session.qrUrl) await this.waitForChange(session, weixin ? 20_000 : 15_000);
    if (!session.result && !session.qrUrl) {
      this.finish(session, 'expired', weixin ? '微信二维码生成超时，请重试' : 'QQ 二维码生成超时，请重试');
    }
    if (session.result) throw new ServiceUnavailableException(session.result.message);
    session.displayedUrl = session.qrUrl;
    return {
      mode: 'qr',
      sessionId: session.id,
      qrUrl: session.qrUrl,
      message: weixin ? '请使用手机微信扫描二维码并确认连接' : '请使用手机 QQ 扫描二维码完成绑定',
    };
  }

  private async launchQrSession(session: QrSession, weixin: boolean): Promise<void> {
    const onQrDisplayed = (url: string): void => {
      if (session.result || session.confirmed) return;
      session.qrUrl = url;
      this.signalChange(session);
    };
    let dispose: () => void;
    if (weixin) {
      session.previousAccounts = this.weixinAccounts();
      dispose = await this.launchWeixinLogin({
        onQrDisplayed,
        onSuccess: (alreadyConnected = false) => this.confirmWeixin(session, alreadyConnected),
        onFailure: (message) => this.finish(session, 'failed', message),
      }, session);
    } else {
      const startQrConnect = await this.loadConnector();
      if (session.result) return;
      dispose = startQrConnect({
        onQrDisplayed,
        onQrExpired: () => { session.qrUrl = ''; },
        onSuccess: (credentials) => {
          if (session.result || session.confirmed) return;
          session.credentials = credentials;
          session.confirmed = true;
          this.signalChange(session);
        },
        onFailure: () => {
          if (!session.confirmed) this.finish(session, 'failed', 'QQ 扫码未完成，请重新绑定');
        },
      }, { displayQrCodeToConsole: false, source: 'ai-monitor' });
    }
    if (session.result) dispose();
    else session.dispose = dispose;
  }

  async waitBinding(channel: string, sessionId?: string): Promise<BindingWaitResult> {
    const session = this.sessionFor(channel, sessionId);
    if (!session) return { state: 'expired', connected: false, bound: false, message: '绑定会话不存在或已过期，请重新绑定' };
    if (!session.result && !session.confirmed && session.qrUrl === session.displayedUrl) {
      await this.waitForChange(session, 25_000);
    }
    if (session.result) return session.result;
    if (!session.confirmed) {
      session.displayedUrl = session.qrUrl;
      return { state: 'pending', connected: false, bound: false, message: '等待扫码', qrUrl: session.qrUrl || undefined };
    }
    if (channel === OPENCLAW_WEIXIN) return this.completeWeixinBinding(session);
    session.persisting ??= this.completeQqBinding(session);
    return session.persisting;
  }

  async unbind(channel: string): Promise<boolean> {
    const session = this.sessions.get(channel);
    if (session) {
      this.retireSession(channel, session.id);
      this.cancelSession(session);
    }
    this.sessions.delete(channel);
    return this.replaceBinding(channel);
  }

  async cancelBinding(channel: string, sessionId?: string): Promise<void> {
    const session = this.sessionFor(channel, sessionId);
    if (typeof sessionId === 'string' && SESSION_ID.test(sessionId)) this.retireSession(channel, sessionId);
    if (session) this.cancelSession(session);
  }

  onModuleDestroy(): void {
    for (const session of this.sessions.values()) this.cancelSession(session);
    this.sessions.clear();
    this.retiredSessions.clear();
  }

  async send(channel: string, message: string): Promise<void> {
    const binding = this.loadBindings()[channel];
    if (!this.validBinding(channel, binding)) throw new Error(`OpenClaw channel is not bound: ${channel}`);
    if (channel === OPENCLAW_QQ) {
      await this.sendGatewayAnnouncement(binding, message);
      return;
    }
    const problem = this.weixinProblem(binding);
    if (problem) throw new Error(problem);
    await this.sendDirectMessage(binding, message);
  }

  private async completeQqBinding(session: QrSession): Promise<BindingWaitResult> {
    const credentials = session.credentials ?? [];
    const credential = credentials[0];
    if (credentials.length !== 1 || !credential || typeof credential.appId !== 'string' || !credential.appId.trim()
      || typeof credential.appSecret !== 'string' || !credential.appSecret.trim()
      || typeof credential.userOpenid !== 'string' || !/^[^:\s]+$/.test(credential.userOpenid)) {
      return this.finish(session, 'failed', '请重新扫码并选择一个有效的 QQ 机器人账号');
    }
    try {
      // config set changes the shared default QQ account. Serialize writes even when
      // the previous QR dialog was closed while its CLI command was in flight.
      const write = this.qqWrite.then(async () => {
        if (!session.result) await this.persistQqCredential(credential);
      });
      this.qqWrite = write.catch(() => undefined);
      await write;
      if (session.result) return session.result;
      this.replaceBinding(OPENCLAW_QQ, {
        provider: 'qqbot',
        target: `qqbot:c2c:${credential.userOpenid}`,
        account_id: 'default',
      });
      return this.finish(session, 'bound', 'QQ 机器人绑定已保存');
    } catch {
      return this.finish(session, 'failed', '未能保存 QQ 绑定，请检查 OpenClaw 配置和本地文件权限');
    }
  }

  private confirmWeixin(session: QrSession, alreadyConnected: boolean): void {
    if (session.result || session.confirmed) return;
    const accounts = this.weixinAccounts();
    const previous = session.previousAccounts ?? [];
    // The official CLI can exit 0 without persisting credentials. Never infer the
    // scanner from whichever account happens to have the most recent savedAt.
    const candidates = alreadyConnected ? accounts : accounts.filter((account) =>
      !previous.some((old) => old.accountId === account.accountId && old.savedAt === account.savedAt && old.target === account.target));
    if (candidates.length !== 1) {
      this.finish(session, 'failed', '无法确认本次扫码对应的微信账号，请检查 OpenClaw 微信登录状态后重试');
      return;
    }
    session.weixinAccount = candidates[0];
    session.confirmed = true;
    this.signalChange(session);
  }

  private completeWeixinBinding(session: QrSession): BindingWaitResult {
    const selected = session.weixinAccount;
    const current = this.weixinAccounts().find((account) => account.accountId === selected?.accountId);
    if (!selected || !current || selected.target !== current.target || selected.savedAt !== current.savedAt) {
      return this.finish(session, 'failed', '本次扫码的微信账号已更改或不可用，请重新扫码');
    }
    const previous = session.previousAccounts?.find((account) => account.accountId === selected.accountId && account.target === selected.target);
    if (!current.contextDigest || current.contextDigest === previous?.contextDigest) {
      return {
        state: 'awaiting_context',
        connected: false,
        bound: false,
        message: '扫码已确认，请先在微信中给机器人发送任意一条消息以启用通知',
      };
    }
    try {
      this.replaceBinding(OPENCLAW_WEIXIN, {
        provider: OPENCLAW_WEIXIN,
        target: selected.target,
        account_id: selected.accountId,
      });
      return this.finish(session, 'bound', '微信机器人绑定已保存');
    } catch {
      return this.finish(session, 'failed', '未能保存微信绑定，请检查本地绑定文件和权限');
    }
  }

  private async launchWeixinLogin(callbacks: {
    onQrDisplayed: (url: string) => void;
    onSuccess: (alreadyConnected: boolean) => void;
    onFailure: (message: string) => void;
  }, session: QrSession): Promise<() => void> {
    const { command, args, env } = await this.command(['channels', 'login', '--channel', OPENCLAW_WEIXIN]);
    if (session.result) return () => undefined;
    const child = spawn(command, args, {
      cwd: this.config.projectRoot,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let displayedQr = '';
    let alreadyConnected = false;
    // Decode each stream independently. The plugin writes the link in a separate
    // line and, on some logins, waits for a verification prompt without a newline.
    for (const stream of [child.stdout, child.stderr]) {
      let output = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        if (session.result) return;
        output = (output + chunk).slice(-64_000).replace(/\x1b\[[0-9;]*m/g, '');
        if (/输入手机微信显示的数字|你输入的数字不匹配/.test(output)) {
          callbacks.onFailure('微信要求额外验证，请在 OpenClaw 官方登录流程中完成验证后重新绑定');
          return;
        }
        if (output.includes('保存账号数据失败')) {
          callbacks.onFailure('微信插件未能保存登录信息，请检查 OpenClaw 状态目录权限后重试');
          return;
        }
        if (output.includes('已连接过此 OpenClaw')) alreadyConnected = true;
        const matches = output.matchAll(/(?:二维码链接[:：]|若二维码未能显示或无法使用，你可以访问以下链接以继续：)\s*(data:image\/[^\s]+|https:\/\/[^\s]+)(?=\s)/g);
        const match = [...matches].at(-1);
        if (!match) return;
        output = output.slice(match.index + match[0].length);
        const qrUrl = match[1]?.replace(/[)\]}>,.;]+$/, '');
        if (!qrUrl || qrUrl === displayedQr) return;
        displayedQr = qrUrl;
        callbacks.onQrDisplayed(qrUrl);
      });
    }
    child.once('error', () => callbacks.onFailure('无法启动微信官方登录流程，请检查 OpenClaw 和微信插件'));
    child.once('close', (code) => {
      if (code === 0) callbacks.onSuccess(alreadyConnected);
      else callbacks.onFailure('微信扫码登录未完成，请重新绑定');
    });
    return () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true, stdio: 'ignore',
        });
      } else {
        child.kill();
      }
    };
  }

  private weixinAccounts(): WeixinAccount[] {
    const stateRoot = process.env.OPENCLAW_STATE_DIR?.trim() || process.env.CLAWDBOT_STATE_DIR?.trim() || join(homedir(), '.openclaw');
    const stateDir = join(stateRoot, OPENCLAW_WEIXIN);
    let accountIds: unknown;
    try {
      accountIds = JSON.parse(readFileSync(join(stateDir, 'accounts.json'), 'utf8'));
    } catch {
      return [];
    }
    if (!Array.isArray(accountIds)) return [];
    const accounts: WeixinAccount[] = [];
    for (const accountId of accountIds) {
      if (typeof accountId !== 'string' || !ACCOUNT_ID.test(accountId)) continue;
      const base = join(stateDir, 'accounts', accountId);
      try {
        const account = this.objectValue(JSON.parse(readFileSync(`${base}.json`, 'utf8')));
        if (typeof account.token !== 'string' || !account.token.trim()
          || typeof account.userId !== 'string' || !/^[^@\s]+@im\.wechat$/.test(account.userId)) continue;
        accounts.push({
          accountId,
          target: account.userId,
          savedAt: typeof account.savedAt === 'string' ? account.savedAt : '',
          contextDigest: this.weixinContextDigest(base, account.userId),
        });
      } catch {
        // Ignore incomplete account files while the official login flow is persisting them.
      }
    }
    return accounts;
  }

  private weixinContextDigest(base: string, userId: string): string | undefined {
    try {
      const contexts = this.objectValue(JSON.parse(readFileSync(`${base}.context-tokens.json`, 'utf8')));
      const context = contexts[userId];
      if (typeof context === 'string' && context.trim()) return createHash('sha256').update(context).digest('hex');
    } catch {
      // The first inbound message creates this file.
    }
    return undefined;
  }

  private weixinProblem(binding: Binding): string | undefined {
    const account = this.weixinAccounts().find((item) => item.accountId === binding.account_id && item.target === binding.target);
    if (!account) return '已保存的微信账号与当前登录信息不匹配，请重新绑定';
    if (!account.contextDigest) return '微信会话不可用，请在微信中给机器人发送任意一条消息后重试';
    return undefined;
  }

  private async persistQqCredential(credential: QrConnectCredentials): Promise<void> {
    mkdirSync(this.outboundDir, { recursive: true });
    const batchPath = join(this.outboundDir, `qq-binding-${randomUUID()}.json`);
    const entries = [
      { path: 'channels.qqbot.enabled', value: true },
      { path: 'channels.qqbot.appId', value: credential.appId },
      { path: 'channels.qqbot.clientSecret', value: credential.appSecret },
      { path: 'channels.qqbot.allowFrom', value: [credential.userOpenid] },
      { path: 'channels.qqbot.streaming', value: { mode: 'partial' } },
      { path: 'channels.qqbot.dmPolicy', value: 'allowlist' },
      { path: 'channels.qqbot.mediaMaxMb', value: 200 },
    ];
    try {
      writeFileSync(batchPath, `${JSON.stringify(entries)}\n`, { encoding: 'utf8', mode: 0o600 });
      chmodSync(batchPath, 0o600);
      await this.run(['config', 'set', '--batch-file', batchPath], 30_000, [credential.appId, credential.appSecret, credential.userOpenid || '']);
    } finally {
      if (existsSync(batchPath)) unlinkSync(batchPath);
    }
  }

  private validBinding(id: string, binding?: Binding): binding is Binding {
    if (!binding || !ACCOUNT_ID.test(binding.account_id)) return false;
    if (id === OPENCLAW_QQ) return binding.provider === 'qqbot' && /^qqbot:c2c:[^:\s]+$/.test(binding.target);
    return id === OPENCLAW_WEIXIN && binding.provider === OPENCLAW_WEIXIN && /^[^@\s]+@im\.wechat$/.test(binding.target);
  }

  private statusItem(id: string, binding?: Binding, payload?: Record<string, unknown>): ChannelStatus {
    const weixin = id === OPENCLAW_WEIXIN;
    const status: ChannelStatus = {
      id,
      label: weixin ? '微信机器人' : 'QQ 机器人',
      bindingMode: 'qr',
      bound: Boolean(binding),
      connected: false,
      deliverable: false,
      error: false,
    };
    if (!binding) return status;
    if (!this.validBinding(id, binding)) return { ...status, error: true, message: '本地绑定信息无效，请重新绑定' };
    if (!payload) return { id, label: status.label, bindingMode: 'qr', bound: true, error: false };

    // channels status --json returns a config-only fallback with exit code zero.
    // A successful RPC normally has channelAccounts and no gatewayReachable flag.
    status.gatewayReachable = Boolean(payload.gatewayReachable !== false && !payload.configOnly
      && !payload.gatewayAuthUnavailable && !payload.error
      && (payload.gatewayReachable === true || payload.channels || payload.channelAccounts));
    // Weixin's direct outbound path needs the matching local context, not a Gateway cron job.
    const directProblem = weixin ? this.weixinProblem(binding) : undefined;
    status.deliverable = weixin && !directProblem;
    if (directProblem && !status.gatewayReachable) return { ...status, error: true, message: directProblem };
    if (!status.gatewayReachable) {
      const reason = payload.gatewayAuthUnavailable ? 'OpenClaw 网关鉴权不可用' : '无法连接 OpenClaw 网关';
      return {
        ...status,
        reconnecting: !payload.gatewayAuthUnavailable,
        error: !weixin,
        message: weixin ? `${reason}，可尝试使用本地微信会话直发` : `本地绑定已保存，${reason}，请检查网关和鉴权配置`,
      };
    }

    const key = binding.provider;
    const accounts = this.objectValue(payload.channelAccounts)[key];
    const defaultId = this.objectValue(payload.channelDefaultAccountId)[key] ?? 'default';
    // channels[key] summarizes the default account. It cannot describe other accounts.
    const snapshot = this.objectValue(Array.isArray(accounts)
      ? accounts.find((item) => this.objectValue(item).accountId === binding.account_id)
      : defaultId === binding.account_id ? this.objectValue(payload.channels)[key] : undefined);
    if (!Object.keys(snapshot).length) {
      if (directProblem) return { ...status, error: true, message: directProblem };
      return {
        ...status,
        reconnecting: true,
        error: !weixin,
        message: weixin ? '网关未报告该微信账号，可尝试使用本地会话直发' : '网关未报告已绑定的 QQ 账号，请检查插件和账号配置',
      };
    }
    if (snapshot.enabled === false || snapshot.configured === false) {
      return { ...status, deliverable: false, error: true, message: '已绑定的账号未启用或配置不完整，请检查 OpenClaw' };
    }
    // QQ exposes connected, while the Weixin long-poller reports running.
    const healthy = !snapshot.healthState || snapshot.healthState === 'healthy';
    // QQ's onReady sets connected and lastConnectedAt but retains the previous
    // socket error. A healthy account can otherwise stay blocked indefinitely.
    const restoredQq = !weixin && snapshot.connected === true && snapshot.running === true
      && typeof snapshot.lastConnectedAt === 'number' && snapshot.lastConnectedAt > 0;
    const connected = healthy && (!snapshot.lastError || restoredQq) && snapshot.running !== false && (snapshot.connected === true
      || (weixin && snapshot.connected === undefined && snapshot.running === true));
    if (directProblem) return { ...status, connected, error: true, message: directProblem };
    if (!connected) {
      return {
        ...status,
        reconnecting: true,
        error: true,
        message: weixin ? '微信收信连接异常，可尝试使用本地会话直发' : '已保存 QQ 绑定，网关尚未确认连接，请检查机器人状态',
      };
    }
    return { ...status, connected: true, deliverable: true };
  }

  private async sendDirectMessage(binding: Binding, message: string): Promise<void> {
    let result: Record<string, unknown>;
    try {
      result = await this.runJson([
        'message', 'send',
        '--channel', binding.provider,
        '--account', binding.account_id,
        '--target', binding.target,
        '--message', message,
        '--json',
      ], 60_000, [binding.target, binding.account_id, message]);
    } catch (error) {
      if (!(error instanceof ProcessExecutionError) || error.interrupted || /timeout|timed out/i.test(error.message)) {
        throw new DeliveryOutcomeUnknownError('微信发送结果无法确认，已停止自动重试', { cause: error });
      }
      if (/sendMessage ret=-2 errmsg=prepare failed/i.test(error.message)) {
        throw new Error('微信会话不可用，请在微信中给机器人发送任意一条消息后重试');
      }
      throw error;
    }
    if (result.action !== 'send' || result.channel !== binding.provider || result.dryRun !== false
      || result.error || result.ok === false || typeof result.messageId !== 'string' || !result.messageId.trim()) {
      throw new DeliveryOutcomeUnknownError('OpenClaw did not confirm direct message delivery');
    }
  }

  private async sendGatewayAnnouncement(binding: Binding, message: string): Promise<void> {
    mkdirSync(this.outboundDir, { recursive: true });
    const messagePath = join(this.outboundDir, `notification-${randomUUID()}.txt`);
    writeFileSync(messagePath, message, { encoding: 'utf8', mode: 0o600 });
    chmodSync(messagePath, 0o600);
    let jobId = '';
    try {
      const created = await this.runJson([
        'cron', 'add',
        '--name', `ai-monitor-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        // Force-run only. A lost add response or failed cleanup must never
        // leave a scheduled announcement that can fire on a later launch.
        '--disabled', '--at', '+24h',
        '--keep-after-run',
        '--command-argv', JSON.stringify([process.execPath, this.emitterPath, this.outboundDir, messagePath]),
        '--command-cwd', this.config.projectRoot,
        '--timeout-seconds', '30',
        '--output-max-bytes', '16000',
        '--announce',
        '--channel', binding.provider,
        '--to', binding.target,
        '--account', binding.account_id,
        '--json',
      ], 45_000, [binding.target, binding.account_id]).catch((error: unknown) => {
        if (process.env.AIMONITOR_MANAGED_GATEWAY === '1' && error instanceof ProcessExecutionError
          && (error.interrupted || /gateway (?:closed|unavailable|not reachable|timeout)|ECONNREFUSED|ECONNRESET|1006|timed out/i.test(error.message))) {
          throw new GatewayNotReadyError('QQ 网关连接中，等待就绪后投递');
        }
        throw error;
      });
      const id = created.id ?? created.jobId ?? created.job_id ?? this.objectValue(created.job).id;
      if (created.created === false || typeof id !== 'string' || !/^[\w-]+$/.test(id)) {
        throw new Error('OpenClaw did not return a notification job id');
      }
      jobId = id;
      const active = this.loadBindings()[OPENCLAW_QQ];
      if (active?.target !== binding.target || active.account_id !== binding.account_id) {
        throw new Error('QQ 绑定已更改，已停止本次投递');
      }
      let runId: string | undefined;
      try {
        const result = await this.runJson(['cron', 'run', jobId, '--wait', '--wait-timeout', '2m', '--poll-interval', '1s'], 150_000, [binding.target, binding.account_id]);
        if (typeof result.runId === 'string' && result.runId) runId = result.runId;
      } catch {
        // A failed run also exits nonzero. Only this new job's history can
        // distinguish an explicit rejection from a missing acknowledgement.
      }
      let history: Record<string, unknown>;
      try {
        const args = ['cron', 'runs', '--id', jobId, '--limit', '1'];
        if (runId) args.push('--run-id', runId);
        history = await this.runJson(args, 30_000, [binding.target, binding.account_id]);
      } catch (error) {
        throw new DeliveryOutcomeUnknownError(
          'QQ 消息可能已送达，但 OpenClaw 历史记录无法读取，已停止自动重试',
          { cause: error },
        );
      }
      const latest = Array.isArray(history.entries) ? this.objectValue(history.entries[0]) : {};
      if (latest.jobId !== jobId || (runId && latest.runId !== runId)) {
        throw new DeliveryOutcomeUnknownError('QQ 投递记录与本次任务不匹配，已停止自动重试');
      }
      if (latest.status !== 'ok' || latest.delivered !== true || latest.deliveryStatus !== 'delivered') {
        const explicitlyNotDelivered = ['ok', 'error', 'failed'].includes(String(latest.status).toLowerCase())
          && latest.delivered === false
          && ['not-delivered', 'error', 'failed'].includes(String(latest.deliveryStatus).toLowerCase());
        if (!explicitlyNotDelivered) {
          throw new DeliveryOutcomeUnknownError('QQ 消息可能已送达，但 Gateway 未给出明确投递结果');
        }
        throw new Error('OpenClaw Gateway did not confirm QQ message delivery');
      }
    } finally {
      rmSync(messagePath, { force: true });
      if (jobId) {
        try {
          await this.run(['cron', 'rm', jobId, '--json'], 30_000);
        } catch {
          // Cleanup is best-effort after the Gateway has completed the delivery.
        }
      }
    }
  }

  private async runJson(args: string[], timeoutMs: number, redact: string[] = []): Promise<Record<string, unknown>> {
    const output = await this.run(args, timeoutMs, redact);
    let payload: unknown;
    try {
      payload = JSON.parse(output);
    } catch {
      throw new Error('OpenClaw returned invalid JSON');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('OpenClaw returned an unexpected response');
    return payload as Record<string, unknown>;
  }

  private async run(args: string[], timeoutMs: number, redact: string[] = []): Promise<string> {
    const invocation = await this.command(args);
    return this.runner.run(invocation.command, invocation.args, {
      timeoutMs,
      cwd: this.config.projectRoot,
      env: invocation.env,
      redact: [...redact, invocation.env.OPENCLAW_GATEWAY_TOKEN ?? '', invocation.env.OPENCLAW_GATEWAY_PASSWORD ?? ''],
    });
  }

  private async command(args: string[]) {
    const env = { ...process.env };
    delete env.AIMONITOR_REPLY_TOKEN;
    delete env.AIMONITOR_INGEST_TOKEN;
    delete env.AIMONITOR_APPRISE_URLS;
    if (!env.OPENCLAW_GATEWAY_TOKEN && !env.OPENCLAW_GATEWAY_PASSWORD
      && !env.OPENCLAW_CONFIG_PATH && env.AIMONITOR_MANAGED_GATEWAY !== '1') {
      const token = await this.gatewayToken();
      if (token) env.OPENCLAW_GATEWAY_TOKEN = token;
    }
    const cliModule = this.openClawCliModule();
    return cliModule
      ? { command: process.execPath, args: [cliModule, ...args], env }
      : { command: 'openclaw', args, env };
  }

  private openClawCliModule(): string | null {
    const configured = process.env.AIMONITOR_OPENCLAW_CLI_PATH?.trim();
    const candidates = [
      configured,
      join(dirname(process.execPath), 'node_modules', 'openclaw', 'openclaw.mjs'),
      join(this.config.projectRoot, 'node_modules', 'openclaw', 'openclaw.mjs'),
    ].filter((value): value is string => Boolean(value));
    return candidates.find((candidate) => existsSync(candidate)) || null;
  }

  private async gatewayToken(): Promise<string> {
    if (process.platform !== 'win32') return '';
    try {
      const output = await this.runner.run('reg.exe', ['query', 'HKCU\\Environment', '/v', 'OPENCLAW_GATEWAY_TOKEN'], { timeoutMs: 5_000 });
      const match = output.match(/OPENCLAW_GATEWAY_TOKEN\s+REG_\w+\s+(.+)$/m);
      return match?.[1]?.trim() || '';
    } catch {
      return '';
    }
  }

  private loadBindings(): Bindings {
    if (!existsSync(this.config.openClawBindingsPath)) return {};
    let payload: unknown;
    try {
      payload = JSON.parse(readFileSync(this.config.openClawBindingsPath, 'utf8'));
    } catch {
      throw new Error('OpenClaw notification binding file is invalid');
    }
    const document = this.objectValue(payload);
    if (document.version === 1) return {};
    if (document.version !== 2 || !document.bindings || typeof document.bindings !== 'object' || Array.isArray(document.bindings)) {
      throw new Error('OpenClaw notification binding file is invalid');
    }
    const raw = this.objectValue(document.bindings);
    const bindings: Bindings = {};
    for (const [channel, value] of Object.entries(raw)) {
      const item = this.objectValue(value);
      if (typeof item.provider === 'string' && item.provider && typeof item.target === 'string' && item.target && typeof item.account_id === 'string' && item.account_id) {
        bindings[channel] = { provider: item.provider, target: item.target, account_id: item.account_id };
      }
    }
    return bindings;
  }

  private replaceBinding(channel: string, next?: Binding): boolean {
    const bindings = this.loadBindings();
    const previous = bindings[channel];
    if (!previous && !next) return false;
    if (next) bindings[channel] = next;
    else delete bindings[channel];
    mkdirSync(dirname(this.config.openClawBindingsPath), { recursive: true });
    const temporary = `${this.config.openClawBindingsPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify({ version: 2, bindings }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      chmodSync(temporary, 0o600);
      if (previous && (previous.provider !== next?.provider || previous.target !== next.target || previous.account_id !== next.account_id)) {
        this.database.cancelPendingChannelDeliveries(channel);
      }
      renameSync(temporary, this.config.openClawBindingsPath);
    } finally {
      rmSync(temporary, { force: true });
    }
    return true;
  }

  private sessionFor(channel: string, sessionId?: string): QrSession | undefined {
    const session = this.sessions.get(channel);
    if (session && (session.id === sessionId || (session.legacy && sessionId === undefined))) return session;
    return undefined;
  }

  // A close can reach the server before its aborted start request. Remember
  // recently closed IDs so that late starts cannot displace a newer dialog.
  private retireSession(channel: string, id: string): void {
    const now = performance.now();
    for (const [key, expires] of this.retiredSessions) {
      if (expires <= now) this.retiredSessions.delete(key);
    }
    this.retiredSessions.set(`${channel}:${id}`, now + QR_LIFETIME_MS);
  }

  private cancelSession(session: QrSession): void {
    this.finish(session, 'cancelled', '本次扫码绑定已取消');
  }

  private finish(session: QrSession, state: 'bound' | 'failed' | 'expired' | 'cancelled', message: string): BindingWaitResult {
    if (session.result) return session.result;
    session.result = { state, connected: session.confirmed, bound: state === 'bound', message };
    clearTimeout(session.expiry);
    session.credentials = undefined;
    session.previousAccounts = undefined;
    session.weixinAccount = undefined;
    session.qrUrl = '';
    session.displayedUrl = undefined;
    this.signalChange(session);
    session.dispose?.();
    session.dispose = undefined;
    return session.result;
  }

  private signalChange(session: QrSession): void {
    for (const notify of session.waiters) notify();
  }

  private waitForChange(session: QrSession, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const resume = (): void => {
        clearTimeout(timer);
        session.waiters.delete(resume);
        resolve();
      };
      const timer = setTimeout(resume, timeoutMs);
      session.waiters.add(resume);
    });
  }

  private async loadConnector(): Promise<typeof StartQrConnect> {
    // The connector's CommonJS export is invalid under its own `type: module` package.
    // Native import selects the published ESM entry without patching the dependency.
    const nativeImport = new Function('specifier', 'return import(specifier)') as (
      specifier: string,
    ) => Promise<{ startQrConnect: typeof StartQrConnect }>;
    return (await nativeImport('@tencent-connect/qqbot-connector')).startQrConnect;
  }

  private objectValue(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  }
}
