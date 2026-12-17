import { Injectable, Optional, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { watch, type FSWatcher } from 'chokidar';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { AppConfigService } from '../config/app-config.service';
import { ChannelsService } from '../channels/channels.service';
import { EventIngestionService } from './event-ingestion.service';
import { parseClaudeDesktopTranscriptLine } from './claude-desktop-parser';
import { SessionSourcesService } from '../session-sources/session-sources.service';
import { readSessionFileSync } from '../session-sources/safe-file';
import { createdSinceBinding, sessionLines, visitSessionFiles } from '../session-sources/session-files';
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
  private boundAt = 0;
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
      this.boundAt = Date.now();
      this.watchRoot(true);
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

  private watchRoot(initial = false): void {
    const { root, generation } = this.source;
    if (this.watcher || !root || !existsSync(root)) return;
    const resolved = resolve(root);
    const predicate = (path: string): boolean => generation === this.source.generation
      && this.source.accepts(path) && !path.toLowerCase().endsWith('audit.jsonl');
    visitSessionFiles(resolved, this.source.recursive, predicate,
      (path, stats) => {
        if (initial || !createdSinceBinding(stats, this.boundAt)) this.startupTranscriptFiles.set(path, stats.size);
      },
      () => this.source.report({ diagnostic: '无法扫描会话目录' }));
    this.source.report({ files: this.startupTranscriptFiles.size });
    const watcher = watch(resolved, {
      followSymlinks: false,
      depth: this.source.recursive ? undefined : 0,
      ignoreInitial: false,
      ignored: (path, stats) => Boolean(stats?.isSymbolicLink() || (stats?.isFile() && !predicate(path))),
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
    });
    const observe = (path: string) => { if (predicate(path)) this.enqueue(path); };
    watcher.on('add', observe).on('change', observe);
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

  private prefixDigest(bytes: Buffer, length: number): string {
    return createHash('sha256').update(bytes.subarray(0, length)).digest('hex');
  }

  private syncTranscriptFile(path: string): void {
    if (!existsSync(path)) return;
    const bytes = readSessionFileSync(this.source.root, path);
    const startupSize = this.startupTranscriptFiles.get(path) ?? 0;
    let current = this.transcriptFiles.get(path);
    if (!current) {
      const { birthtimeMs } = statSync(path);
      current = this.emptyFileState(birthtimeMs > 0 ? birthtimeMs : Date.now());
    }
    const rewrittenPrefix = current.offset > 0
      && bytes.length >= current.offset
      && current.prefixDigest
      && this.prefixDigest(bytes, current.offset) !== current.prefixDigest;
    if (bytes.length < current.offset || rewrittenPrefix) {
      current = this.emptyFileState(current.birthtimeMs);
    }
    let offset = current.offset;
    for (const { line, end } of sessionLines(bytes, current.offset)) {
      offset = end;
      if (!line.trim()) continue;
      const row = sessionRecord(line);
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
      // Both "add" and "change" can be the first successful read. Parse
      // pre-binding rows for context and deduplication, without side effects.
      if (end <= startupSize) {
        if (parsed.terminalIdentity) this.seenTerminalIds.add(parsed.terminalIdentity);
        continue;
      }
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
    if (offset > current.offset) current.prefixDigest = this.prefixDigest(bytes, offset);
    current.offset = offset;
    this.transcriptFiles.set(path, current);
    this.startupTranscriptFiles.delete(path);
    this.source.report({
      files: this.transcriptFiles.size + this.startupTranscriptFiles.size,
      lastReadAt: new Date().toISOString(), diagnostic: '',
    });
  }
}

/** Compatibility export for integrations that imported the pre-session watcher name. */
export { ClaudeDesktopTranscriptWatcherService as ClaudeDesktopAuditWatcherService };
