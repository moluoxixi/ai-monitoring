import { Injectable, Optional, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { watch, type FSWatcher } from 'chokidar';
import { existsSync, readdirSync, statSync, type Dirent, type Stats } from 'node:fs';
import { join, sep } from 'node:path';
import { CodexDirectoryWatcher } from './codex-directory-watcher';
import { createHash } from 'node:crypto';
import { DatabaseService } from '../database/database.service';
import type { FileHandle } from 'node:fs/promises';
import { openSessionFile, verifySessionFile } from '../session-sources/safe-file';
import { SessionSourcesService } from '../session-sources/session-sources.service';
import { BuiltinSessionSource } from './builtin-session-source';
import { AppConfigService } from '../config/app-config.service';
import { ChannelsService } from '../channels/channels.service';
import { EventIngestionService } from './event-ingestion.service';
import { applyCodexSessionLine, emptyFileState, type FileState } from './codex-session-parser';
import { sessionRecord } from './session-record';
export { parseCodexSessionLine } from './codex-session-parser';

// Preserve the pre-refactor import path for integrations outside this workspace.
export { sanitizeFailureMessage, summarizeTask } from '../utils/event-text';

const HEAD_BYTES = 4096;
const TAIL_BYTES = 128;
const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const READ_CHUNK = 256 * 1024;
// Inline tool output can be tens of MiB. Drop an oversized record through LF
// without treating a suffix of its payload as a new JSONL record.
const MAX_LINE_BYTES = 8 * 1024 * 1024;

interface Cursor extends FileState {
  observedSize?: number;
  oversizedThrough?: number;
  head?: string;
  headLength?: number;
  anchor?: Buffer;
}

interface Baseline {
  identity: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  inspectUntil?: number;
}

const fileIdentity = (stats: Stats): string => `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;

const snapshot = (stats: Stats): Baseline => ({
  identity: fileIdentity(stats), size: stats.size, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs,
});

const unchangedHistory = (baseline: Baseline | undefined, stats: Stats, identity = fileIdentity(stats)): boolean =>
  Boolean(baseline && baseline.inspectUntil === undefined && baseline.identity === identity && baseline.size === stats.size
    && baseline.mtimeMs === stats.mtimeMs && baseline.ctimeMs === stats.ctimeMs);

const filesystemErrorCode = (error: unknown): string => {
  if (!error || typeof error !== 'object' || !('code' in error)) return '';
  return String((error as { code?: unknown }).code || '');
};

const isTransientDiscoveryError = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes(filesystemErrorCode(error));

@Injectable()
export class CodexSessionWatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CodexSessionWatcherService.name);
  private readonly source: BuiltinSessionSource;
  private readonly files = new Map<string, Cursor>();
  private readonly baselines = new Map<string, Baseline>();
  private readonly active = new Set<string>();
  private readonly delayed = new Map<string, NodeJS.Timeout>();
  private readonly rechecks = new Map<string, NodeJS.Timeout>();
  private readonly live = new Set<string>();
  private readonly waiting = new Set<string>();
  private readonly reading = new Map<string, Promise<void>>();
  private scan?: Generator<string | null>;
  private watcher: FSWatcher | CodexDirectoryWatcher | null = null;
  private fallback = false;
  private closing = Promise.resolve();
  private discoveryTimer?: NodeJS.Timeout;
  private cutoff = Date.now();
  private readonly desktopStartedAt?: number;

  constructor(
    config: AppConfigService,
    private readonly channels: ChannelsService,
    private readonly ingestion: EventIngestionService,
    @Optional() sources?: SessionSourcesService,
    @Optional() private readonly database?: DatabaseService,
  ) {
    this.desktopStartedAt = config.desktopStartedAt;
    this.source = new BuiltinSessionSource('codex', config.codexSessionsPath, sources);
  }

  onModuleInit(): void {
    this.source.bind((changed) => {
      this.stop();
      if (!this.source.enabled) return;
      // Only initial desktop startup includes time spent in plugin setup.
      // A rule change or re-enable always starts from its own boundary.
      this.cutoff = changed ? Date.now() : (this.desktopStartedAt ?? Date.now());
      this.captureBaseline(changed);
      this.start();
      this.discoveryTimer = setInterval(() => {
        if (!this.watcher) this.start();
        else this.discoverFiles(128);
      }, 2_000);
    });
  }

  // Freeze sizes before returning from init/save. An async 'add' can already
  // include a live append and must never move this boundary forward. No file
  // contents are needed until a session changes.
  private captureBaseline(changed: boolean): void {
    for (const path of this.paths(this.source.root)) {
      if (!path) continue;
      try {
        const stats = statSync(path);
        // Always freeze EOF. File timestamps can lead the JS clock on Windows
        // or be rounded down. Use mtime only to select startup candidates, then
        // require an actual record timestamp strictly inside this launch.
        const baseline = snapshot(stats);
        if (!changed && stats.mtimeMs >= this.cutoff - 1_000) {
          const capturedAt = Date.now();
          if (capturedAt > this.cutoff) baseline.inspectUntil = capturedAt;
        }
        this.baselines.set(path, baseline);
      } catch (error) {
        this.warnDiscoveryFailure('inspect file', error);
      }
    }
  }

  private start(): void {
    const { root, generation } = this.source;
    if (!existsSync(root)) {
      this.source.report({ diagnostic: '等待会话目录' });
      return;
    }
    this.source.report({ files: this.baselines.size, diagnostic: '' });
    const polling = this.fallback || /^(true|1)$/i.test(process.env.CHOKIDAR_USEPOLLING || '');
    const watcher = polling ? watch(root, {
      usePolling: true, interval: this.fallback ? 1000 : 100,
      alwaysStat: true,
      ignoreInitial: false,
      followSymlinks: false,
      depth: this.source.recursive ? undefined : 0,
      ignored: (path, stats) => Boolean(stats?.isSymbolicLink() || (stats?.isFile() && !this.source.accepts(path))),
    }) : new CodexDirectoryWatcher(root, this.source.recursive, path => this.source.accepts(path));
    this.watcher = watcher;
    watcher.on('add', (path: string, stats?: Stats) => {
      if (generation !== this.source.generation || !stats?.isFile() || !this.source.accepts(path)) return;
      const baseline = this.baselines.get(path);
      // Cold histories need no reads until resumed. The frozen boundary still
      // lets us restore context and recognize a split line on the next append.
      if (unchangedHistory(baseline, stats)) return;
      if (baseline) this.enqueue(path, true);
      else this.changed(path);
    });
    watcher.on('change', (path: string) => {
      if (generation === this.source.generation && this.source.accepts(path)) this.changed(path);
    });
    watcher.on('unlink', (path: string) => {
      if (generation !== this.source.generation) return;
      this.files.delete(path);
      this.baselines.delete(path);
      this.active.delete(path);
      this.reportFiles();
    });
    watcher.on('unlinkDir', (dir: string) => {
      if (generation !== this.source.generation) return;
      for (const index of [this.files, this.baselines, this.active]) {
        for (const path of index.keys()) if (path.startsWith(dir + sep)) index.delete(path);
      }
      this.reportFiles();
    });
    watcher.on('error', () => {
      if (generation !== this.source.generation || this.watcher !== watcher) return;
      if (watcher instanceof CodexDirectoryWatcher) {
        this.fallback = true;
        void watcher.close();
        this.watcher = null;
        this.start();
      }
      this.source.report({ diagnostic: '监听异常，正在补查文件' });
    });
  }

  private stop(): void {
    clearInterval(this.discoveryTimer);
    for (const timer of [...this.delayed.values(), ...this.rechecks.values()]) clearTimeout(timer);
    this.delayed.clear();
    this.rechecks.clear();
    this.active.clear();
    this.files.clear();
    this.baselines.clear();
    this.waiting.clear();
    this.live.clear();
    this.scan = undefined;
    const watcher = this.watcher;
    this.watcher = null;
    if (watcher) {
      const closing = watcher.close();
      this.closing = this.closing.then(() => closing);
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.source.destroy();
    this.stop();
    await Promise.all([this.closing, this.queue]);
  }

  private changed(path: string): void {
    this.active.delete(path);
    this.active.add(path);
    if (this.active.size > 32) this.active.delete(this.active.values().next().value!);
    if (!this.delayed.has(path)) {
      this.delayed.set(path, setTimeout(() => {
        this.delayed.delete(path);
        this.enqueue(path);
      }, 10));
    }
    // Filesystem notifications may coalesce the final append with the preceding partial line.
    clearTimeout(this.rechecks.get(path));
    this.rechecks.set(path, setTimeout(() => {
      this.rechecks.delete(path);
      this.checkSize(path);
    }, 65));
  }

  async syncFile(path: string, live = true, readLimit?: number): Promise<void> {
    if (!this.source.accepts(path)) return;
    const { generation, root } = this.source;
    const file = await openSessionFile(root, path);
    try {
      const stats = await file.stat();
      const size = Math.min(stats.size, readLimit ?? stats.size);
      const identity = fileIdentity(stats);
      const baseline = this.baselines.get(path);
      // Native change events can describe writes that predate enumeration.
      // Preserve the byte boundary and defer reading until the file changes.
      if (unchangedHistory(baseline, stats, identity)) return;
      const previous = this.files.get(path);
      let reset = !previous || previous.identity !== identity || size < previous.offset;
      let head: Buffer | undefined;
      if (!reset && previous?.head && previous.headLength) {
        head = await this.readBytes(file, 0, Math.min(size, HEAD_BYTES));
        reset = previous.head !== digest(head.subarray(0, previous.headLength));
      }
      if (!reset && previous?.anchor) {
        const anchor = await this.readBytes(file, previous.offset - previous.anchor.length, previous.offset);
        reset = !previous.anchor.equals(anchor);
      }
      if (generation !== this.source.generation) return;
      const state: Cursor = !reset && previous
        ? { ...previous, ownedTurnIds: new Set(previous.ownedTurnIds), ignoredTurnIds: new Set(previous.ignoredTurnIds) }
        : emptyFileState(identity, 0);
      if (!reset && head && head.length > (state.headLength ?? 0)) {
        state.head = digest(head);
        state.headLength = head.length;
      }
      const key = digest(path);
      const signature = 'codex-v1:' + (this.source.baselineAt ?? 0);
      if (!previous && this.database) {
        const saved = this.database.sessionFileCursor('codex', key);
        if (saved && saved.signature === signature && saved.identity === identity
          && Number.isSafeInteger(saved.offset) && saved.offset > 0 && saved.offset <= size) {
          await this.restoreCursor(file, state, saved.offset, saved.digest);
          if (generation !== this.source.generation) return;
        }
      }
      let checkpoint: { offset: number; digest: string } | undefined;
      const original = baseline?.identity === identity && baseline.size <= size;
      const skipThrough = original ? baseline.size : 0;
      const observed = original || (!reset && previous !== undefined);
      const parts: Buffer[] = [];
      // An oversized unfinished line has no useful payload left. Retain the
      // committed LF boundary separately and resume searching for its newline.
      let position = state.oversizedThrough && size > state.oversizedThrough
        ? state.oversizedThrough : state.offset;
      let oversized = position > state.offset;
      let skipped = false;
      let preceding = !oversized && state.anchor ? state.anchor : Buffer.alloc(0);
      while (position < size) {
        const bytes = await this.readBytes(file, position, Math.min(size, position + READ_CHUNK));
        if (!bytes.length) return;
        const current = await verifySessionFile(root, path, file);
        if (generation !== this.source.generation || current.size < size) return;
        if (position === 0) {
          state.headLength = Math.min(bytes.length, HEAD_BYTES);
          state.head = digest(bytes.subarray(0, state.headLength));
        }
        // Keep the full trailing fingerprint even when LF is the first byte
        // of a new chunk or the only byte appended since the previous read.
        const tailAt = (end: number): Buffer => end >= TAIL_BYTES
          ? bytes.subarray(end - TAIL_BYTES, end)
          : Buffer.concat([preceding, bytes.subarray(0, end)]).subarray(-TAIL_BYTES);
        let start = 0;
        for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
          const tail = bytes.subarray(start, end);
          const tooLarge = oversized || position + end - state.offset > MAX_LINE_BYTES;
          const line = tooLarge ? null : parts.length ? Buffer.concat([...parts, tail]) : tail;
          oversized = false;
          state.oversizedThrough = undefined;
          parts.length = 0;
          start = end + 1;
          state.offset = position + start;
          if (!line) {
            skipped = true;
            continue;
          }
          if (!line.length) continue;
          const row = sessionRecord(line.toString('utf8'));
          const parsed = applyCodexSessionLine(row, state);
          // Restoring a SQLite cursor restores parsing context only. Records
          // written while stopped never enter ingestion or suppress failures.
          // An unknown file can also be a copy or a delayed discovery. Require
          // a live timestamp unless an append was actually observed.
          const stale = parsed.timestampMs !== null ? parsed.timestampMs < this.cutoff : !observed;
          const duringStartup = baseline?.inspectUntil !== undefined && parsed.timestampMs !== null
            && parsed.timestampMs > this.cutoff && parsed.timestampMs <= baseline.inspectUntil;
          if (!live || (state.offset <= skipThrough && !duringStartup) || stale) {
            // A duplicate terminal can be appended with a rewritten timestamp.
            const turn = parsed.event?.metadata.turn_id;
            if (typeof turn === 'string') state.ignoredTurnIds.add(turn);
            continue;
          }
          if (parsed.suppressProvisional && parsed.sessionId) {
            this.ingestion.suppressProvisionalFailures?.(parsed.client, parsed.sessionId);
          }
          if (!parsed.event) continue;
          if (parsed.event.status === 'completed' && !this.source.matches(row)) continue;
          const channels = this.source.notify ? this.channels.deliveryChannels() : [];
          if (parsed.answerSource) this.ingestion.ingest(parsed.event, channels, parsed.answerSource);
          else this.ingestion.ingest(parsed.event, channels);
          this.source.report({ lastMatchAt: new Date().toISOString() });
          // A restart can safely rebuild this boundary from the owner alone.
          // Never advance past an open turn or commit a position before ingest.
          if (this.database && !state.internalTurn && !state.startedTurnId && !state.startedAt && !state.ownedTurnIds.size
            && !state.activeOwnedTurnId && !state.taskSummary && !state.answerSource) {
            checkpoint = { offset: state.offset, digest: this.fingerprint(state, tailAt(start)) };
          }
        }
        if (position + bytes.length - state.offset > MAX_LINE_BYTES) {
          oversized = true;
          parts.length = 0;
          state.oversizedThrough = position + bytes.length;
        } else if (start < bytes.length) {
          parts.push(bytes.subarray(start));
        }
        if (start) state.anchor = Buffer.from(tailAt(start));
        preceding = tailAt(bytes.length);
        position += bytes.length;
      }
      if (checkpoint && this.database) {
        this.database.commitSessionFile('codex', key, {
          ...checkpoint, identity, signature, size, baseline: 0, mtime: stats.mtimeMs,
        }, [], () => undefined);
      }
      state.observedSize = size;
      this.baselines.delete(path);
      this.files.set(path, state);
      this.reportFiles();
      this.source.report({
        lastReadAt: new Date().toISOString(),
        diagnostic: skipped || oversized ? '单条记录超过 8 MiB，已跳过' : '',
      });
    } finally {
      await file.close();
    }
  }

  private fingerprint(state: Cursor, tail: Buffer): string {
    return tail.length + ':' + state.headLength + ':' + digest(JSON.stringify([
      state.head, digest(tail), state.sessionId, state.isFork, state.forkCreatedAtMs, state.client, state.isSubagent,
    ]));
  }

  private async restoreCursor(file: FileHandle, state: Cursor, offset: number, stamp: string): Promise<void> {
    const [tailLength, headLength] = stamp.split(':').map(Number);
    if (!tailLength || tailLength > Math.min(TAIL_BYTES, offset) || !Number.isInteger(tailLength)
      || !headLength || headLength > HEAD_BYTES || !Number.isInteger(headLength)) return;
    // Owner metadata may include long instructions. A missing owner in this
    // bounded prefix falls back to normal replay instead of guessing its ID.
    const prefix = await this.readBytes(file, 0, Math.min(Math.max(offset, headLength), READ_CHUNK));
    if (prefix.length < headLength) return;
    const recovered: Cursor = emptyFileState(state.identity, offset);
    let start = 0;
    for (let end = prefix.indexOf(10); end >= 0 && end < offset; end = prefix.indexOf(10, start)) {
      applyCodexSessionLine(prefix.toString('utf8', start, end), recovered);
      if (recovered.ownerEstablished) break;
      start = end + 1;
    }
    if (!recovered.ownerEstablished) return;
    recovered.headLength = headLength;
    recovered.head = digest(prefix.subarray(0, headLength));
    recovered.anchor = await this.readBytes(file, offset - tailLength, offset);
    if (recovered.anchor.at(-1) !== 10 || this.fingerprint(recovered, recovered.anchor) !== stamp) return;
    Object.assign(state, recovered);
  }

  private reportFiles(): void {
    this.source.report({ files: this.files.size + this.baselines.size });
  }

  private get queue(): Promise<void> {
    return this.drain();
  }

  private async drain(): Promise<void> {
    while (this.reading.size) await Promise.all(this.reading.values());
  }

  private enqueue(path: string, fromDiscovery = false): void {
    // Coalesce duplicate signals. A live write during a read needs one more pass.
    if (fromDiscovery && this.reading.has(path)) return;
    if (fromDiscovery) {
      if (!this.live.has(path)) this.waiting.add(path);
    } else {
      this.waiting.delete(path);
      this.live.add(path);
    }
    this.pump();
  }

  private pump(): void {
    // A new completion must not wait for every recent file on a cold start.
    this.schedule(this.live);
    this.schedule(this.waiting);
  }

  private schedule(pending: Set<string>): void {
    const { generation } = this.source;
    for (const path of pending) {
      // Independent files can overlap I/O. A single file always has one owner.
      if (this.reading.size >= 3) return;
      if (this.reading.has(path)) continue;
      pending.delete(path);
      const read = this.syncFile(path).catch((error: unknown) => {
        if (generation !== this.source.generation || isTransientDiscoveryError(error)) return;
        this.source.report({ diagnostic: '读取会话失败，稍后重试' });
        this.logger.warn('Unable to read Codex session update');
      }).finally(() => {
        this.reading.delete(path);
        this.pump();
      });
      this.reading.set(path, read);
    }
  }

  private checkSize(path: string): void {
    try {
      const size = this.fileSize(path);
      const baseline = this.baselines.get(path);
      if (this.files.get(path)?.observedSize === size || (baseline?.size === size && baseline.inspectUntil === undefined)) return;
      this.enqueue(path, true);
    } catch (error) {
      this.warnDiscoveryFailure('inspect file', error);
    }
  }

  private discoverFiles(budget = Number.POSITIVE_INFINITY): void {
    if (!this.source.enabled) return;
    if (this.watcher instanceof CodexDirectoryWatcher) this.watcher.reconcile(this.source.root);
    for (const path of this.active) this.checkSize(path);
    this.scan ??= this.paths(this.source.root);
    for (let i = 0; i < budget; i++) {
      const next = this.scan.next();
      if (next.done) {
        this.scan = undefined;
        break;
      }
      if (next.value && !this.active.has(next.value)) this.checkSize(next.value);
    }
  }

  private *paths(directory: string): Generator<string | null> {
    let entries: Dirent[];
    try {
      entries = this.readDirectory(directory);
    } catch (error) {
      this.warnDiscoveryFailure('read directory', error);
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      // Charge the scan budget for every entry. Ignored names and empty
      // subtrees must not make a reconciliation tick walk the whole tree.
      yield entry.isFile() && this.source.accepts(path) ? path : null;
      if (entry.isDirectory() && this.source.recursive) {
        if (this.watcher instanceof CodexDirectoryWatcher) this.watcher.reconcile(path);
        yield* this.paths(path);
      }
    }
  }

  private readDirectory(directory: string): Dirent[] {
    return readdirSync(directory, { withFileTypes: true });
  }

  private fileSize(path: string): number {
    return statSync(path).size;
  }

  private warnDiscoveryFailure(action: string, error: unknown): void {
    if (isTransientDiscoveryError(error)) return;
    this.source.report({ diagnostic: '文件扫描异常，稍后重试' });
    this.logger.warn(`Unable to ${action} while scanning Codex sessions`);
  }

  private async readBytes(file: FileHandle, start: number, end: number): Promise<Buffer> {
    const buffer = Buffer.allocUnsafe(end - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead);
  }
}
