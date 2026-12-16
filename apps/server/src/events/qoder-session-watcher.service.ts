import { Injectable, Optional, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { watch, type FSWatcher } from 'chokidar';
import { existsSync, readdirSync, statSync, type Stats } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { AppConfigService } from '../config/app-config.service';
import { ChannelsService } from '../channels/channels.service';
import { EventIngestionService } from './event-ingestion.service';
import {
  completionEvent, normalizedPath, parseQoderDesktopCompletionLine, parseQoderSessionLine,
  type QoderClient, type QoderDesktopCompletion,
} from './qoder-session-parser';
import type { FileHandle } from 'node:fs/promises';
import { SessionSourcesService } from '../session-sources/session-sources.service';
import { openSessionFile, verifySessionFile, withinRoot } from '../session-sources/safe-file';
import { BuiltinSessionSource } from './builtin-session-source';
import { sessionRecord } from './session-record';
export { parseQoderDesktopCompletionLine, parseQoderSessionLine, type QoderDesktopCompletion } from './qoder-session-parser';

interface FileState {
  identity: string;
  offset: number;
  prefixLength: number;
  prefix: string;
  anchorLength: number;
  anchor: string;
  sessionId: string;
  turnId: string;
  taskSummary: string;
  answerSource: string;
  cwd: string;
  client: QoderClient | null;
}

interface SessionContext {
  path: string;
  turnId: string;
  taskSummary: string;
  answerSource: string;
  cwd: string;
  client: 'qoder-desktop' | 'qoder-quest';
}

type SourceRoot = {
  root: string;
  accepts: (path: string) => boolean;
};

type PendingCompletion = {
  completion: QoderDesktopCompletion;
  retryTimer: NodeJS.Timeout;
  expiryTimer: NodeJS.Timeout;
};

const fileIdentity = (stats: Stats): string => `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
const isQoderTranscript = (path: string): boolean => extname(path).toLowerCase() === '.jsonl';
const isQoderAgentLog = (path: string): boolean => basename(path).toLowerCase() === 'agent.log';

@Injectable()
export class QoderSessionWatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QoderSessionWatcherService.name);
  private readonly source: BuiltinSessionSource;
  private readonly desktopEnabled: boolean;
  private readonly cliFiles = new Set<string>();
  private readonly cliTranscript = (path: string): boolean => this.source.accepts(path);
  private readonly desktopTranscript = (path: string): boolean => isQoderTranscript(path)
    && (normalizedPath(path).includes('/transcript/') || this.source.accepts(path));
  private readonly files = new Map<string, FileState>();
  private readonly sessions = new Map<string, SessionContext>();
  private readonly pendingCompletions = new Map<string, PendingCompletion>();
  private readonly deliveredTurns = new Set<string>();
  private readonly startupFiles = new Map<string, number>();
  private readonly roots: SourceRoot[] = [];
  private readonly watchers: FSWatcher[] = [];
  private queue = Promise.resolve();
  private discoveryTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly channels: ChannelsService,
    private readonly ingestion: EventIngestionService,
    @Optional() sources?: SessionSourcesService,
  ) {
    this.source = new BuiltinSessionSource('qoder-cli', config.qoderSessionsPath, sources);
    this.desktopEnabled = sources?.legacyAutoStart !== false || (config.qoderAutoStart && !!process.env.AIMONITOR_QODER_LOGS_PATH?.trim());
  }

  onModuleInit(): void {
    this.source.bind(() => {
      this.stop();
      if (!this.source.enabled && !this.desktopEnabled) return;
      this.startRoots();
      this.discoveryTimer = setInterval(() => {
        this.startRoots();
        for (const { root, accepts } of this.roots) {
          for (const path of this.captureFiles(root, accepts).keys()) {
            if (!this.files.has(path) && !this.startupFiles.has(path)) this.enqueue(path, true);
          }
        }
      }, 30_000);
    });
  }

  private startRoots(): void {
    const cli = this.source;
    const desktop = this.config.qoderSessionsPath;
    if (this.desktopEnabled) {
      this.startRoot(desktop, this.desktopTranscript);
      this.startRoot(this.config.qoderLogsPath, isQoderAgentLog);
    }
    if (cli.enabled && (!this.desktopEnabled || cli.root !== desktop)) {
      this.startRoot(cli.root, this.cliTranscript);
    }
  }

  private stop(): void {
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    for (const id of this.pendingCompletions.keys()) this.clearPendingCompletion(id);
    const closing = Promise.all(this.watchers.splice(0).map((watcher) => watcher.close()));
    this.queue = this.queue.then(async () => { await closing; });
    this.roots.length = 0;
    this.startupFiles.clear();
    this.files.clear();
    this.sessions.clear();
    this.cliFiles.clear();
  }

  async onModuleDestroy(): Promise<void> {
    this.source.destroy();
    this.stop();
    await this.queue;
  }

  async syncFile(path: string, createDeliveries = true, readLimit?: number): Promise<void> {
    const desktopRoot = isQoderAgentLog(path) ? this.config.qoderLogsPath : this.config.qoderSessionsPath;
    const cli = this.source.accepts(path);
    const root = cli ? this.source.root : desktopRoot;
    if (!cli && (!this.desktopEnabled || !withinRoot(desktopRoot, path)
      || (!isQoderAgentLog(path) && !this.desktopTranscript(path)))) return;
    const { generation } = this.source;
    const file = await openSessionFile(root, path);
    try {
      await this.readSession(file, root, path, generation, createDeliveries, readLimit);
    } finally {
      await file.close();
    }
  }

  private async readSession(
    file: FileHandle, root: string, path: string, generation: number, createDeliveries: boolean, readLimit?: number,
  ): Promise<void> {
    const stats = await file.stat();
    if (generation !== this.source.generation) return;
    const readableSize = Math.min(stats.size, readLimit ?? stats.size);
    const identity = fileIdentity(stats);
    let state = this.files.get(path);
    let rewritten = false;
    if (state && state.identity === identity && state.offset > 0 && state.prefixLength > 0) {
      const prefixEnd = Math.min(readableSize, state.prefixLength);
      const prefix = prefixEnd === state.prefixLength
        ? (await this.readBytes(file, 0, prefixEnd)).toString('base64')
        : '';
      rewritten = prefix !== state.prefix;
    }
    if (!rewritten && state && state.identity === identity && state.offset > 0 && state.anchorLength > 0) {
      const anchorEnd = Math.min(readableSize, state.offset);
      const anchorStart = anchorEnd - state.anchorLength;
      const anchor = anchorStart >= 0 && anchorEnd === state.offset
        ? (await this.readBytes(file, anchorStart, anchorEnd)).toString('base64')
        : '';
      rewritten = anchor !== state.anchor;
    }
    if (!state || state.identity !== identity || readableSize < state.offset || rewritten) {
      const prefixLength = Math.min(readableSize, 128);
      state = {
        identity,
        offset: 0,
        prefixLength,
        prefix: prefixLength ? (await this.readBytes(file, 0, prefixLength)).toString('base64') : '',
        anchorLength: 0,
        anchor: '',
        sessionId: basename(path, extname(path)),
        turnId: '',
        taskSummary: '',
        answerSource: '',
        cwd: '',
        client: null,
      };
      if (generation !== this.source.generation) return;
      this.files.set(path, state);
    }
    if (readableSize === state.offset) return;

    const start = state.offset;
    const bytes = await this.readBytes(file, start, readableSize);
    await verifySessionFile(root, path, file);
    if (generation !== this.source.generation) return;
    if (this.source.accepts(path)) {
      this.cliFiles.add(path);
      this.source.report({ files: this.cliFiles.size, lastReadAt: new Date().toISOString(), diagnostic: '' });
    }
    const lastNewline = bytes.lastIndexOf(0x0a);
    if (lastNewline < 0) return;
    const lines = bytes.subarray(0, lastNewline + 1).toString('utf8').split('\n');
    for (const rawLine of lines) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line) continue;
      if (generation !== this.source.generation) return;
      if (isQoderAgentLog(path)) await this.handleAgentLogLine(line, path, createDeliveries);
      else this.handleTranscriptLine(line, path, state, createDeliveries);
    }
    state.offset = start + lastNewline + 1;
    if (state.prefixLength === 0 && state.offset > 0) {
      state.prefixLength = Math.min(state.offset, 128);
      state.prefix = (await this.readBytes(file, 0, state.prefixLength)).toString('base64');
    }
    state.anchorLength = Math.min(state.offset, 128);
    state.anchor = state.anchorLength
      ? (await this.readBytes(file, state.offset - state.anchorLength, state.offset)).toString('base64')
      : '';
    if (!isQoderAgentLog(path)) {
      this.deliverPending(state.sessionId);
    }
  }

  private startRoot(root: string, accepts: (path: string) => boolean): void {
    if (!root || !existsSync(root) || this.roots.some((entry) => entry.root === root && entry.accepts === accepts)) return;
    const { generation } = this.source;
    this.roots.push({ root, accepts });
    for (const [path, size] of this.captureFiles(root, accepts)) {
      this.startupFiles.set(path, size);
      if (this.source.accepts(path)) this.cliFiles.add(path);
    }
    if (this.source.enabled) this.source.report({ files: this.cliFiles.size });
    const watcher = watch(root, {
      ignoreInitial: false,
      followSymlinks: false,
      depth: accepts === this.cliTranscript && !this.source.recursive ? 0 : undefined,
      ignored: (path, stats) => Boolean(stats?.isSymbolicLink() || (stats?.isFile() && !accepts(path))),
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
    });
    watcher.on('add', (path) => {
      if (generation !== this.source.generation || !accepts(path)) return;
      const baseline = this.startupFiles.get(path);
      this.startupFiles.delete(path);
      if (baseline === undefined) {
        this.enqueue(path, true);
        return;
      }
      this.enqueue(path, false, baseline);
      this.enqueue(path, true);
    });
    watcher.on('change', (path) => {
      if (generation === this.source.generation && accepts(path)) this.enqueue(path, true);
    });
    watcher.on('unlink', (path) => {
      if (generation !== this.source.generation) return;
      if (this.cliFiles.delete(path)) this.source.report({ files: this.cliFiles.size });
      this.startupFiles.delete(path);
      this.files.delete(path);
    });
    watcher.on('error', (error) => {
      this.logger.error(`Qoder watcher failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    this.watchers.push(watcher);
  }

  private handleTranscriptLine(line: string, path: string, state: FileState, createDeliveries: boolean): void {
    const row = sessionRecord(line);
    const parsed = parseQoderSessionLine(
      row,
      path,
      state.sessionId,
      state.taskSummary,
      state.client,
      state.answerSource,
      state.turnId,
      state.cwd,
    );
    state.sessionId = parsed.sessionId;
    state.turnId = parsed.turnId;
    state.taskSummary = parsed.taskSummary;
    state.answerSource = parsed.answerSource;
    state.cwd = parsed.cwd;
    state.client = parsed.client;
    if (this.desktopEnabled && withinRoot(this.config.qoderSessionsPath, path)
      && (parsed.client === 'qoder-desktop' || parsed.client === 'qoder-quest')) {
      this.sessions.set(parsed.sessionId, {
        path,
        turnId: parsed.turnId,
        taskSummary: parsed.taskSummary,
        answerSource: parsed.answerSource,
        cwd: parsed.cwd,
        client: parsed.client,
      });
    }
    if (!createDeliveries || !parsed.event || !this.source.accepts(path) || !this.source.matches(row)) return;
    const channels = this.source.notify ? this.channels.deliveryChannels() : [];
    this.ingestion.ingest(parsed.event, channels, parsed.answerSource);
    this.source.report({ lastMatchAt: new Date().toISOString() });
  }

  private async handleAgentLogLine(line: string, path: string, createDeliveries: boolean): Promise<void> {
    const completion = parseQoderDesktopCompletionLine(line, path);
    if (!completion) return;
    if (!createDeliveries) return;
    this.setPendingCompletion(completion);
    await this.refreshSessionContext(completion.sessionId);
    this.deliverPending(completion.sessionId);
  }

  private async refreshSessionContext(sessionId: string): Promise<SessionContext | undefined> {
    let context = this.sessions.get(sessionId);
    const transcriptPath = context?.path || this.findTranscriptPath(sessionId);
    if (transcriptPath && existsSync(transcriptPath)) {
      await this.syncFile(transcriptPath, false);
      context = this.sessions.get(sessionId);
    }
    return context;
  }

  private setPendingCompletion(completion: QoderDesktopCompletion): void {
    this.clearPendingCompletion(completion.sessionId);
    const retryDelay = Math.max(100, this.config.answerCaptureGraceMs || 0);
    const retryTimer = setTimeout(() => {
      this.queue = this.queue.then(async () => {
        await this.refreshSessionContext(completion.sessionId);
        this.deliverPending(completion.sessionId);
      }).catch((error: unknown) => {
        this.logger.warn(`Unable to retry Qoder completion: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, retryDelay);
    const expiryTimer = setTimeout(() => this.clearPendingCompletion(completion.sessionId), 60_000);
    this.pendingCompletions.set(completion.sessionId, { completion, retryTimer, expiryTimer });
  }

  private deliverPending(sessionId: string): void {
    const pending = this.pendingCompletions.get(sessionId);
    const context = this.sessions.get(sessionId);
    if (!pending || !context || context.client !== pending.completion.client) return;
    const deliveredKey = context.turnId
      ? `${pending.completion.client}:${sessionId}:${context.turnId}`
      : '';
    if (deliveredKey && this.deliveredTurns.has(deliveredKey)) {
      this.clearPendingCompletion(sessionId);
      return;
    }
    if (!context.answerSource) return;
    const event = completionEvent(
      pending.completion.client,
      sessionId,
      pending.completion.completionId,
      context.taskSummary,
      'qoder-log',
      context.cwd,
    );
    this.ingestion.ingest(event, this.channels.deliveryChannels(), context.answerSource);
    if (deliveredKey) this.rememberDelivered(deliveredKey);
    this.clearPendingCompletion(sessionId);
    this.clearSessionContext(sessionId, context.path);
  }

  private rememberDelivered(key: string): void {
    this.deliveredTurns.add(key);
    if (this.deliveredTurns.size <= 2_048) return;
    const oldest = this.deliveredTurns.values().next().value as string | undefined;
    if (oldest) this.deliveredTurns.delete(oldest);
  }

  private clearPendingCompletion(sessionId: string): void {
    const pending = this.pendingCompletions.get(sessionId);
    if (!pending) return;
    clearTimeout(pending.retryTimer);
    clearTimeout(pending.expiryTimer);
    this.pendingCompletions.delete(sessionId);
  }

  private findTranscriptPath(sessionId: string): string {
    if (!this.config.qoderSessionsPath || !existsSync(this.config.qoderSessionsPath)) return '';
    const expected = `${sessionId}.jsonl`.toLowerCase();
    for (const path of this.captureFiles(this.config.qoderSessionsPath, isQoderTranscript).keys()) {
      if (basename(path).toLowerCase() === expected && normalizedPath(path).includes('/transcript/')) return path;
    }
    return '';
  }

  private clearSessionContext(sessionId: string, path: string): void {
    const context = this.sessions.get(sessionId);
    if (context) this.sessions.set(sessionId, { ...context, taskSummary: '', answerSource: '' });
    const state = this.files.get(path);
    if (state?.sessionId === sessionId) {
      state.taskSummary = '';
      state.answerSource = '';
    }
  }

  private enqueue(path: string, createDeliveries: boolean, readLimit?: number): void {
    const { generation } = this.source;
    this.queue = this.queue.then(() => {
      if (generation === this.source.generation) return this.syncFile(path, createDeliveries, readLimit);
    }).catch((error: unknown) => {
      if (generation === this.source.generation && this.source.accepts(path)) {
        this.source.report({ diagnostic: '会话文件读取失败' });
      }
      this.logger.warn(`Unable to read Qoder update: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private captureFiles(root: string, accepts: (path: string) => boolean): Map<string, number> {
    const files = new Map<string, number>();
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory() && (accepts !== this.cliTranscript || this.source.recursive)) visit(path);
        else if (entry.isFile() && accepts(path)) files.set(path, statSync(path).size);
      }
    };
    try {
      visit(root);
    } catch {
      return new Map();
    }
    return files;
  }

  private async readBytes(file: FileHandle, start: number, end: number): Promise<Buffer> {
    if (end <= start) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    const stream = file.createReadStream({ start, end: end - 1, autoClose: false });
    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
}
