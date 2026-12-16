import { Injectable, Optional, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { watch, type FSWatcher } from 'chokidar';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AppConfigService } from '../config/app-config.service';
import { ChannelsService } from '../channels/channels.service';
import { EventIngestionService } from './event-ingestion.service';
import { parseClaudeDesktopTranscriptLine } from './claude-desktop-parser';
import { SessionSourcesService } from '../session-sources/session-sources.service';
import { readSessionFileSync } from '../session-sources/safe-file';
import { BuiltinSessionSource } from './builtin-session-source';
import { sessionRecord } from './session-record';
export { claudeDesktopTerminalEventId, parseClaudeDesktopTranscriptLine, type ClaudeDesktopTranscriptResult } from './claude-desktop-parser';

interface TranscriptFileState {
  offset: number;
  sessionId: string;
  taskSummary: string;
  answerSource: string;
  desktopTranscript: boolean;
  cwd: string;
  birthtimeMs: number;
  prefixDigest: string;
}

@Injectable()
export class ClaudeDesktopTranscriptWatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ClaudeDesktopTranscriptWatcherService.name);
  private readonly transcriptFiles = new Map<string, TranscriptFileState>();
  private readonly startupTranscriptFiles = new Map<string, number>();
  private readonly seenTerminalIds = new Set<string>();
  private readonly source: BuiltinSessionSource;
  private watcher?: FSWatcher;
  private queue = Promise.resolve();
  private discoveryTimer: NodeJS.Timeout | null = null;

  constructor(
    config: AppConfigService,
    private readonly channels: ChannelsService,
    private readonly ingestion: EventIngestionService,
    @Optional() sources?: SessionSourcesService,
  ) {
    this.source = new BuiltinSessionSource('claude-desktop', config.claudeDesktopTranscriptsPath, sources);
  }

  onModuleInit(): void {
    this.source.bind(() => {
      this.stop();
      if (!this.source.enabled) return;
      this.watchRoot();
      this.discoveryTimer = setInterval(() => this.watchRoot(), 2_000);
    });
  }

  private stop(): void {
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    const closing = this.watcher?.close();
    this.watcher = undefined;
    if (closing) this.queue = this.queue.then(() => closing);
    this.transcriptFiles.clear();
    this.startupTranscriptFiles.clear();
  }

  async onModuleDestroy(): Promise<void> {
    this.source.destroy();
    this.stop();
    await this.queue;
  }

  private watchRoot(): void {
    const { root, generation } = this.source;
    if (this.watcher || !root || !existsSync(root)) return;
    const resolved = resolve(root);
    const predicate = (path: string): boolean => generation === this.source.generation
      && this.source.accepts(path) && !path.toLowerCase().endsWith('audit.jsonl');
    this.captureStartupFiles(resolved, predicate).forEach((path) => {
      try {
        this.startupTranscriptFiles.set(path, statSync(path).size);
      } catch {
        // Chokidar will treat files that disappear during discovery normally.
      }
    });
    this.source.report({ files: this.startupTranscriptFiles.size });
    const watcher = watch(resolved, {
      followSymlinks: false,
      depth: this.source.recursive ? undefined : 0,
      ignoreInitial: false,
      ignored: (path, stats) => Boolean(stats?.isSymbolicLink() || (stats?.isFile() && !predicate(path))),
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
    });
    watcher.on('add', (path) => this.addFile(path, predicate));
    watcher.on('change', (path) => {
      if (predicate(path)) this.enqueue(path);
    });
    watcher.on('unlink', (path) => {
      if (generation !== this.source.generation) return;
      this.transcriptFiles.delete(path);
      this.startupTranscriptFiles.delete(path);
      this.source.report({ files: this.transcriptFiles.size + this.startupTranscriptFiles.size });
    });
    watcher.on('error', (error) => this.logger.warn(
      `Claude Desktop transcript watcher failed: ${error instanceof Error ? error.message : String(error)}`,
    ));
    this.watcher = watcher;
  }

  private addFile(path: string, predicate: (path: string) => boolean): void {
    if (!predicate(path)) return;
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(path);
    } catch {
      return;
    }
    const size = stats.size;
    const observedAt = Date.now();
    const birthtimeMs = Number.isFinite(stats.birthtimeMs) && stats.birthtimeMs > 0
      ? stats.birthtimeMs
      : observedAt;
    const startupSize = this.startupTranscriptFiles.get(path);
    this.startupTranscriptFiles.delete(path);
    const state = startupSize !== undefined
      ? this.seedStartupFile(path, startupSize, birthtimeMs)
      : this.emptyFileState(birthtimeMs);
    this.transcriptFiles.set(path, state);
    this.source.report({ files: this.transcriptFiles.size + this.startupTranscriptFiles.size });
    if (size > state.offset) {
      this.enqueue(path);
    }
  }

  private enqueue(path: string): void {
    const { generation } = this.source;
    this.queue = this.queue.then(() => {
      if (generation === this.source.generation) this.syncTranscriptFile(path);
    }).catch((error) => {
      this.source.report({ diagnostic: '无法读取会话文件' });
      this.logger.warn(`Unable to read Claude Desktop transcript update: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private emptyFileState(birthtimeMs: number): TranscriptFileState {
    return {
      offset: 0,
      sessionId: '',
      taskSummary: '',
      answerSource: '',
      desktopTranscript: false,
      cwd: '',
      birthtimeMs,
      prefixDigest: '',
    };
  }

  private seedStartupFile(path: string, snapshotSize: number, birthtimeMs: number): TranscriptFileState {
    const state = this.emptyFileState(birthtimeMs);
    let bytes: Buffer;
    try {
      bytes = readSessionFileSync(this.source.root, path);
    } catch {
      state.offset = snapshotSize;
      return state;
    }
    const snapshotEnd = Math.min(snapshotSize, bytes.length);
    const lastNewline = bytes.subarray(0, snapshotEnd).lastIndexOf(0x0a);
    state.offset = lastNewline < 0 ? 0 : lastNewline + 1;
    state.prefixDigest = this.prefixDigest(bytes, state.offset);
    const source = bytes.subarray(0, state.offset).toString('utf8');
    for (const rawLine of source.split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      const parsed = parseClaudeDesktopTranscriptLine(
        rawLine,
        state.sessionId,
        state.taskSummary,
        state.answerSource,
        state.desktopTranscript,
        state.cwd,
      );
      state.sessionId = parsed.sessionId;
      state.taskSummary = parsed.taskSummary;
      state.answerSource = parsed.event ? '' : parsed.answerSource;
      state.desktopTranscript = parsed.desktopTranscript;
      state.cwd = parsed.cwd;
      if (parsed.terminalIdentity) this.seenTerminalIds.add(parsed.terminalIdentity);
    }
    return state;
  }

  private prefixDigest(bytes: Buffer, length: number): string {
    return createHash('sha256').update(bytes.subarray(0, length)).digest('hex');
  }

  private captureStartupFiles(root: string, predicate: (path: string) => boolean): string[] {
    const files: string[] = [];
    const visit = (directory: string): void => {
      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch {
        this.source.report({ diagnostic: '无法扫描会话目录' });
        return;
      }
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory() && this.source.recursive) visit(path);
        else if (entry.isFile() && predicate(path)) files.push(path);
      }
    };
    visit(root);
    return files;
  }

  private syncTranscriptFile(path: string): void {
    if (!existsSync(path)) return;
    const bytes = readSessionFileSync(this.source.root, path);
    const current = this.transcriptFiles.get(path) || this.emptyFileState(Date.now());
    const rewrittenPrefix = current.offset > 0
      && bytes.length >= current.offset
      && current.prefixDigest
      && this.prefixDigest(bytes, current.offset) !== current.prefixDigest;
    if (bytes.length < current.offset || rewrittenPrefix) {
      current.offset = 0;
      current.sessionId = '';
      current.taskSummary = '';
      current.answerSource = '';
      current.desktopTranscript = false;
      current.cwd = '';
      current.prefixDigest = '';
    }
    const chunk = bytes.subarray(current.offset);
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline < 0) return;
    const complete = chunk.subarray(0, lastNewline + 1).toString('utf8');
    for (const rawLine of complete.split('\n')) {
      if (!rawLine.trim()) continue;
      const row = sessionRecord(rawLine);
      const parsed = parseClaudeDesktopTranscriptLine(
        row,
        current.sessionId,
        current.taskSummary,
        current.answerSource,
        current.desktopTranscript,
        current.cwd,
      );
      current.sessionId = parsed.sessionId;
      current.taskSummary = parsed.taskSummary;
      current.answerSource = parsed.event ? '' : parsed.answerSource;
      current.desktopTranscript = parsed.desktopTranscript;
      current.cwd = parsed.cwd;
      if (parsed.suppressProvisional && parsed.sessionId) {
        this.ingestion.suppressProvisionalFailures?.('claude-desktop', parsed.sessionId);
      }
      if (!parsed.event) continue;
      const duplicateTerminal = Boolean(
        parsed.terminalIdentity && this.seenTerminalIds.has(parsed.terminalIdentity),
      );
      const copiedHistory = parsed.terminalTimestampMs !== undefined
        && parsed.terminalTimestampMs < current.birthtimeMs;
      if (parsed.terminalIdentity) this.seenTerminalIds.add(parsed.terminalIdentity);
      if (duplicateTerminal || copiedHistory) continue;
      if (parsed.event.status === 'completed' && !this.source.matches(row)) continue;
      const channels = this.source.notify ? this.channels.deliveryChannels() : [];
      this.ingestion.ingest(parsed.event, channels, parsed.answerSource || undefined);
      this.source.report({ lastMatchAt: new Date().toISOString() });
    }
    current.offset += lastNewline + 1;
    current.prefixDigest = this.prefixDigest(bytes, current.offset);
    this.transcriptFiles.set(path, current);
    this.source.report({ lastReadAt: new Date().toISOString(), diagnostic: '' });
  }
}

/** Compatibility export for integrations that imported the pre-session watcher name. */
export { ClaudeDesktopTranscriptWatcherService as ClaudeDesktopAuditWatcherService };
