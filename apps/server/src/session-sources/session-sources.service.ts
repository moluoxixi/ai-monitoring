import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AppConfigService } from '../config/app-config.service';
import { recordValue } from '../utils/event-record';
import { canPickDirectory } from './directory-picker';
import { approvedRoot, overlaps } from './session-roots';
import { parseRule } from './session-rule';
import type { BuiltinPreset, SessionRoot, SessionSource, SourceStatus } from './session-source.types';

// Only the standard Codex archive is read-only. A custom source may have
// unrelated directories with the same basename, so compare full paths.
const archiveKey = (path: string) => process.platform === 'linux' ? path
  : process.platform === 'darwin' ? path.replace(/^\/private(?=\/(?:tmp|var)\/)/, '').toLowerCase() : path.toLowerCase();

const CUSTOM_ID = /^custom-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const MAX_SOURCES = 100;
type Retired = { id: string; name: string };

function builtin(id: BuiltinPreset, name: string, path: string, enabled: boolean): SessionSource {
  return {
    id, enabled, notify: true, rootId: 'builtin-' + id, revision: 0,
    rule: {
      version: 1, preset: id, name, root: path, pattern: '**/*.jsonl', format: 'jsonl',
      completion: id === 'codex'
        ? { field: 'payload.type', equals: 'task_complete' }
        : { field: 'message.stop_reason', equals: 'end_turn' },
    },
  };
}

@Injectable()
export class SessionSourcesService {
  private readonly logger = new Logger(SessionSourcesService.name);
  private readonly archivePrefix?: string;
  private readonly file: string;
  private readonly roots = new Map<string, SessionRoot>();
  private readonly desktopRoots = new Map<string, SessionRoot>();
  private readonly sources = new Map<string, SessionSource>();
  private readonly history = new Map<string, Retired>();
  private readonly status = new Map<string, SourceStatus>();
  private readonly listeners = new Set<() => void>();
  private readonly invalid: unknown[] = [];
  private corrupt = false;
  private readonly installedAt?: number;
  readonly legacyAutoStart: boolean;

  constructor(private readonly config: AppConfigService) {
    this.archivePrefix = config.codexArchiveRoot && archiveKey(config.codexArchiveRoot) + sep;
    this.file = join(config.dataRoot, 'session-sources.json');
    const existing = existsSync(this.file);
    const document = this.readDocument(existing);
    this.legacyAutoStart = existing ? document.legacyAutoStart === true : existsSync(config.dbPath);
    this.installedAt = this.legacyAutoStart ? undefined
      : typeof document.installedAt === 'number' ? document.installedAt : Date.now();
    this.loadRoots(document);
    for (const source of [
      builtin('codex', 'Codex', config.codexSessionsPath, true),
      builtin('claude-desktop', 'Claude Desktop', config.claudeDesktopTranscriptsPath,
        this.legacyAutoStart || !!process.env.AIMONITOR_CLAUDE_DESKTOP_TRANSCRIPTS_PATH?.trim()),
      builtin('qoder-cli', 'Qoder CLI', config.qoderSessionsPath,
        this.legacyAutoStart || (config.qoderAutoStart && !!process.env.AIMONITOR_QODER_SESSIONS_PATH?.trim())),
    ]) {
      if (source.enabled) source.baselineAt = this.installedAt;
      this.roots.set(source.rootId, { id: source.rootId, path: source.rule.root, preset: source.id as BuiltinPreset });
      this.sources.set(source.id, source);
    }
    if (Array.isArray(document.retired)) {
      for (const item of document.retired) {
        const { id, name } = recordValue(item);
        if (typeof id === 'string' && CUSTOM_ID.test(id) && typeof name === 'string') {
          this.history.set(id, { id, name: name.slice(0, 80) });
        }
      }
    }
    if (Array.isArray(document.sources)) {
      // Validate overrides against the saved set, not against paths they supersede.
      for (const item of document.sources) {
        const { id } = recordValue(item);
        const current = typeof id === 'string' && this.sources.get(id);
        if (current) current.enabled = false;
      }
      for (const item of document.sources) this.restore(item);
    }
    if (!existing) {
      // Remember whether the database predates file rules before SQLite creates it.
      try { this.persist(); } catch { this.logger.warn('会话来源初始配置未写入，请检查数据目录权限'); }
    }
    if (this.corrupt) this.report('codex', { diagnostic: '会话规则文件损坏，正在使用默认设置，请修复后重启' });
  }

  isCodexArchiveFile(path: string): boolean {
    return !!this.archivePrefix && archiveKey(path).startsWith(this.archivePrefix);
  }

  list(): SessionSource[] { return [...this.sources.values()]; }
  get(id: string): SessionSource | undefined { return this.sources.get(id); }
  retired(): Retired[] { return [...this.history.values()]; }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  report(id: string, status: Partial<SourceStatus>): void {
    if (this.sources.has(id)) this.status.set(id, { ...this.status.get(id), ...status });
  }

  catalog() {
    return {
      roots: [...this.roots.values()],
      sources: this.list().map(source => ({ ...source, ...this.status.get(source.id) })),
      canPickDirectory: canPickDirectory(),
    };
  }

  grant(path: string): SessionRoot {
    const root = approvedRoot(path);
    const prior = [...this.roots.values()].find(item => item.path === root.path);
    if (prior) return prior;
    if (this.desktopRoots.size >= MAX_SOURCES) throw new BadRequestException('授权目录数量已达上限');
    this.desktopRoots.set(root.id, root);
    try { this.persist(); } catch (error) {
      this.desktopRoots.delete(root.id);
      throw error;
    }
    this.roots.set(root.id, root);
    return root;
  }

  save(raw: unknown) {
    const input = recordValue(raw);
    if (Object.keys(input).some(key => !['id', 'rule', 'rootId', 'revision', 'enabled', 'notify'].includes(key))) {
      throw new BadRequestException('来源配置包含不支持的字段');
    }
    const creating = input.id === undefined;
    const id = creating ? 'custom-' + randomUUID() : input.id;
    if (typeof id !== 'string') throw new BadRequestException('来源标识无效');
    const previous = creating ? undefined : this.requireRevision(id, input.revision);
    if (creating && this.sources.size >= MAX_SOURCES + 3) throw new BadRequestException('来源数量已达上限');
    const candidate = this.validate(id, input);
    const unchanged = previous && previous.enabled === candidate.enabled
      && isDeepStrictEqual({ ...previous.rule, name: candidate.rule.name }, candidate.rule);
    const source: SessionSource = {
      ...candidate, revision: (previous?.revision ?? 0) + 1,
      baselineAt: unchanged ? previous.baselineAt : candidate.rule.preset === 'custom'
        ? Math.max(Date.now(), (previous?.baselineAt ?? 0) + 1) : Date.now(),
    };
    const next = new Map(this.sources).set(id, source);
    this.persist([...next.values()]);
    this.sources.set(id, source);
    if (!unchanged) this.status.delete(id);
    this.emit();
    return this.catalog();
  }

  remove(id: string, revision: number) {
    const previous = this.requireRevision(id, revision);
    if (previous.rule.preset !== 'custom') throw new BadRequestException('内置来源仅可停用');
    const retired = { id, name: previous.rule.name };
    this.persist(this.list().filter(source => source.id !== id), [...this.retired(), retired]);
    this.sources.delete(id);
    this.history.set(id, retired);
    this.status.delete(id);
    this.emit();
    return this.catalog();
  }

  private requireRevision(id: string, revision: unknown): SessionSource {
    const current = this.sources.get(id);
    if (!current) throw new NotFoundException('未找到该会话来源');
    if (revision !== current.revision) throw new ConflictException('配置已变更，请刷新后再保存');
    return current;
  }

  private validate(id: string, input: Record<string, unknown>): Omit<SessionSource, 'revision'> {
    const rule = parseRule(input.rule);
    const { rootId, enabled, notify = this.sources.get(id)?.notify ?? false } = input;
    if (typeof enabled !== 'boolean' || typeof notify !== 'boolean') throw new BadRequestException('启用及通知设置应为布尔值');
    const custom = rule.preset === 'custom';
    if (custom ? !CUSTOM_ID.test(id) : rule.preset !== id) throw new BadRequestException('不能变更来源身份或类型');
    const root = typeof rootId === 'string' && this.roots.get(rootId);
    if (!root || root.path !== rule.root || (root.preset && root.preset !== rule.preset)) {
      throw new BadRequestException('请从当前服务已授权的目录中选择会话路径');
    }
    if (enabled) {
      if (!root.preset && approvedRoot(rule.root).id !== root.id) throw new BadRequestException('会话目录已变更，请重新确认');
      const conflict = this.list().find(other => other.enabled && other.id !== id && overlaps(rule, other.rule));
      if (conflict) throw new ConflictException('文件匹配范围与已启用的「' + conflict.rule.name + '」重叠');
    }
    return { id, rootId: root.id, rule, enabled, notify };
  }

  private readDocument(existing: boolean): Record<string, unknown> {
    if (!existing) return {};
    try {
      const doc = recordValue(JSON.parse(readFileSync(this.file, 'utf8')));
      if (doc.version === 1 && Array.isArray(doc.sources)) return doc;
    } catch { /* Keep the original file intact. */ }
    this.corrupt = true;
    this.logger.warn('无法加载会话规则文件，保留原文件并使用内置配置');
    return {};
  }

  private loadRoots(document: Record<string, unknown>): void {
    try {
      const allowed: unknown = JSON.parse(this.config.sessionRoots || '[]');
      if (!Array.isArray(allowed)) throw new Error();
      for (const path of allowed) {
        try {
          const root = approvedRoot(path);
          this.roots.set(root.id, root);
        } catch { this.logger.warn('已忽略不可用的会话授权目录'); }
      }
    } catch { this.logger.warn('AIMONITOR_SESSION_ROOTS 应为 JSON 数组'); }
    if (Array.isArray(document.desktopRoots)) {
      for (const item of document.desktopRoots) {
        const { id, path } = recordValue(item);
        if (typeof id !== 'string' || typeof path !== 'string') continue;
        this.desktopRoots.set(id, { id, path });
        if (!canPickDirectory()) continue;
        try {
          const root = approvedRoot(path);
          if (root.id === id) this.roots.set(id, root);
        } catch { this.logger.warn('已跳过失效的桌面目录授权'); }
      }
    }
  }

  private restore(raw: unknown): void {
    const value = recordValue(raw);
    const { id, revision, baselineAt } = value;
    try {
      if (typeof id !== 'string' || this.history.has(id) || this.sources.get(id)?.revision
        || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new Error();
      if (value.rootId === 'builtin-' + id && this.sources.has(id)) {
        value.rule = { ...recordValue(value.rule), root: this.sources.get(id)!.rule.root };
      }
      try {
        const source = this.validate(id, value);
        this.sources.set(id, { ...source, revision, baselineAt: typeof baselineAt === 'number' ? baselineAt : undefined });
      } catch {
        // A removed mount must not silently start a different reader or hide historical events.
        const rule = parseRule(value.rule);
        if ((rule.preset === 'custom' ? !CUSTOM_ID.test(id) : rule.preset !== id)
          || typeof value.rootId !== 'string' || typeof value.notify !== 'boolean') throw new Error();
        this.sources.set(id, { id, rule, revision, rootId: value.rootId, enabled: false, notify: value.notify });
        this.report(id, { diagnostic: '来源已暂停，请重新确认目录授权及文件匹配范围' });
      }
    } catch {
      this.invalid.push(raw);
      this.logger.warn('已隔离无效或目录未授权的会话来源，请检查规则文件');
    }
  }

  private persist(sources = this.list(), retired = this.retired()): void {
    if (this.corrupt) throw new ServiceUnavailableException('规则文件不可读，请修复后重新启动服务');
    const document = {
      version: 1, legacyAutoStart: this.legacyAutoStart, installedAt: this.installedAt, desktopRoots: [...this.desktopRoots.values()],
      sources: [...sources.filter(source => source.revision > 0), ...this.invalid], retired,
    };
    const tempPath = this.file + '.' + randomUUID() + '.tmp';
    try {
      mkdirSync(this.config.dataRoot, { recursive: true });
      writeFileSync(tempPath, JSON.stringify(document, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(tempPath, this.file);
    } catch {
      try { unlinkSync(tempPath); } catch { /* nothing to remove */ }
      throw new ServiceUnavailableException('无法写入会话规则，请检查数据目录权限');
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { this.logger.warn('会话监听器更新失败，请重启服务并检查来源状态'); }
    }
  }
}
