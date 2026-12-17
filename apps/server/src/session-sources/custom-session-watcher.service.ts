import { BadRequestException, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { watch, type FSWatcher } from 'chokidar';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ChannelsService } from '../channels/channels.service';
import { DatabaseService, type SessionFileCursor } from '../database/database.service';
import { EventIngestionService } from '../events/event-ingestion.service';
import { scopedSourceEventId } from '../events/event-normalizer';
import { openSessionFile, readSessionFileSync, verifySessionFile } from './safe-file';
import { visitSessionFiles } from './session-files';
import { matchesFile, matchCustom, snapshotRows } from './session-rule';
import type { SessionSource } from './session-source.types';
import { SessionSourcesService } from './session-sources.service';

const WINDOW = 128 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
const MAX_SNAPSHOT = 4 * 1024 * 1024;
const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const identity = (s: Stats): string => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
const terminalId = (id: string, session: string, turn: string): string =>
  scopedSourceEventId('custom-session', id, JSON.stringify([session, turn]));
const signature = ({ rule, baselineAt }: SessionSource): string => {
  const { root, format, pattern, fields, completion, records, where } = rule;
  return digest(JSON.stringify([baselineAt, root, format, pattern, records, fields?.sessionId, fields?.turnId,
    fields?.answer, completion.field, completion.equals, where?.[0]?.field, where?.[0]?.equals]));
};

interface Reader {
  source: SessionSource;
  signature: string;
  startup: Map<string, Baseline>;
  files: Map<string, Job>;
  initial: Set<Job>;
  waiters: Set<() => void>;
}
interface Baseline {
  identity: string;
  size: number;
  snapshot?: { digest: string; matches: Match[] };
}
interface Root {
  watcher: FSWatcher;
  readers: Reader[];
  ready: boolean;
}
interface Job {
  reader: Reader;
  path: string;
  key: string;
  startup?: Baseline;
  observed?: string;
  running?: boolean;
  again?: boolean;
  retries: number;
  retry?: NodeJS.Timeout;
}
type Match = { key: string; history: true; hasAnswer: false } | {
  key: string;
  history: false;
  hasAnswer: boolean;
  session: string;
  turn: string;
  answer?: string;
  eventId: string;
};

const read = async (file: FileHandle, start: number, length: number): Promise<Buffer> => {
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(bytes, offset, length - offset, start + offset);
    if (!bytesRead) throw new Error('文件在读取中变化');
    offset += bytesRead;
  }
  return bytes;
};

// Compare both ends of consumed data. Truncation and growing rewrites can reuse an inode.
async function anchors(file: FileHandle, offset: number): Promise<string> {
  if (!offset) return '';
  const length = Math.min(256, offset);
  const head = await read(file, 0, length);
  const tail = await read(file, offset - length, length);
  return digest(Buffer.concat([head, tail]));
}

async function block(file: FileHandle, start: number, end: number, window = WINDOW) {
  const chunks: Buffer[] = [];
  let size = 0;
  while (start + size < end) {
    const bytes = await read(file, start + size, Math.min(window, end - start - size));
    chunks.push(bytes);
    size += bytes.length;
    if (bytes.includes(10)) break;
    if (size >= MAX_LINE) {
      // Discard an oversized record, never its neighbours. An unfinished record
      // keeps the previous cursor until its newline arrives, including on restart.
      while (start + size < end) {
        const chunk = await read(file, start + size, Math.min(WINDOW, end - start - size));
        const nl = chunk.indexOf(10);
        if (nl >= 0) return { bytes: chunk.subarray(nl + 1), skipped: size + nl + 1, partial: false };
        size += chunk.length;
      }
      return { bytes: Buffer.alloc(0), skipped: 0, partial: true };
    }
  }
  return { bytes: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks), skipped: 0, partial: false };
}

function parseRow(bytes: Buffer): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(bytes.toString('utf8'));
    if (row && typeof row === 'object' && !Array.isArray(row)) return row as Record<string, unknown>;
  } catch { /* A malformed complete row must not block the following turns. */ }
}

// Reconstruct @first on resume without putting transcript content in SQLite.
async function firstRow(file: FileHandle, end: number): Promise<unknown> {
  let offset = 0;
  while (offset < end) {
    const { bytes, skipped } = await block(file, offset, end, 4096);
    offset += skipped;
    let at = 0;
    for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, at)) {
      const row = parseRow(bytes.subarray(at, nl));
      if (row) return row;
      at = nl + 1;
    }
    if (!at && !skipped) break;
    offset += at;
  }
}

@Injectable()
export class CustomSessionWatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly roots = new Map<string, Root>();
  private readonly pending = new Set<Job>();
  private readonly active = new Set<Promise<void>>();
  private readonly closing = new Set<Promise<void>>();
  private unsubscribe?: () => void;
  private timer?: NodeJS.Timeout;
  private scan?: Promise<void>;

  constructor(
    private readonly sources: SessionSourcesService,
    private readonly database: DatabaseService,
    private readonly channels: ChannelsService,
    private readonly ingestion: EventIngestionService,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.sources.subscribe(() => this.refresh());
    this.refresh();
  }

  /** Only an explicit configuration save waits for the baseline. Nest startup stays asynchronous. */
  async readyFor(id: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const source = this.sources.get(id);
      if (!source?.enabled || source.rule.preset !== 'custom') return;
      const root = this.roots.get(source.rule.root);
      const reader = root?.readers.find(item => item.source.id === id);
      if (!root || !reader) {
        this.sources.report(id, { diagnostic: '监听器尚未启动，请检查会话目录' });
        return;
      }
      if (root.ready && !reader.initial.size) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.sources.report(id, { diagnostic: '正在建立历史基线，请稍后刷新确认读取状态' });
        return;
      }
      // A concurrent edit can replace the entire root. Recheck its current generation on wake.
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          reader.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, remaining);
        reader.waiters.add(wake);
      });
    }
  }

  private settle(reader: Reader, job?: Job): void {
    if (job) reader.initial.delete(job);
    if (reader.initial.size) return;
    for (const wake of reader.waiters) wake();
  }

  async onModuleDestroy(): Promise<void> {
    this.unsubscribe?.();
    clearInterval(this.timer);
    for (const root of this.roots.values()) this.stop(root);
    this.roots.clear();
    await Promise.allSettled([...this.active, ...this.closing, this.scan]);
  }

  private refresh(): void {
    const next = new Map<string, Reader[]>();
    const added = new Set<Reader>();
    for (const source of this.sources.list()) {
      if (!source.enabled || source.rule.preset !== 'custom') continue;
      const readers = next.get(source.rule.root) ?? [];
      const key = signature(source);
      let reader = this.roots.get(source.rule.root)?.readers
        .find(item => item.source.id === source.id && item.signature === key);
      if (reader) reader.source = source;
      else {
        reader = { source, signature: key, startup: new Map(), files: new Map(), initial: new Set(), waiters: new Set() };
        added.add(reader);
      }
      readers.push(reader);
      next.set(source.rule.root, readers);
    }
    for (const [path, root] of this.roots) {
      const readers = next.get(path);
      // Editing only a label or notification preference preserves both cursor and open watcher.
      if (readers && readers.length === root.readers.length && readers.every((reader, i) => root.readers[i] === reader)) {
        next.delete(path);
        continue;
      }
      // A sibling rule may change Chokidar's depth or filter. Preserve the
      // boundary and in-flight work of readers that are still enabled.
      this.stop(root, readers);
      this.roots.delete(path);
    }
    for (const [path, readers] of next) this.start(path, readers, added);
    if (!this.roots.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    } else if (!this.timer) {
      this.timer = setInterval(() => {
        this.scan ??= this.reconcile().finally(() => { this.scan = undefined; });
      }, 60_000);
      this.timer.unref();
    }
  }

  private start(path: string, readers: Reader[], added: Set<Reader>): void {
    const recursive = readers.some(({ source }) => source.rule.pattern.startsWith('**/'));
    const accepts = (name: string) => readers.some(({ source }) => matchesFile(source.rule, relative(path, name)));
    const fresh = readers.filter(reader => added.has(reader));
    // Every binding, including a restart with valid SQLite cursors, starts at
    // the files as they are now. An append before Chokidar is ready is live.
    if (fresh.length) {
      const find = (name: string) => fresh.find(({ source }) => matchesFile(source.rule, relative(path, name)));
      visitSessionFiles(path, fresh.some(({ source }) => source.rule.pattern.startsWith('**/')), find,
        (name, stats, reader) => this.capture(reader, name, stats), () => {
          for (const { source } of fresh) this.sources.report(source.id, { diagnostic: '无法扫描会话目录' });
        });
    }
    const watcher = watch(path, {
      followSymlinks: false,
      alwaysStat: true,
      depth: recursive ? undefined : 0,
      ignored: (name, stats) => Boolean(stats?.isSymbolicLink() || (stats?.isFile() && !accepts(name))),
      awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 25 },
    });
    const root = { watcher, readers, ready: false };
    this.roots.set(path, root);
    const observe = (name: string, stats?: Stats) => {
      if (this.roots.get(path) === root && stats?.isFile()) this.observe(root, name, stats);
    };
    watcher.on('add', observe).on('change', observe).on('unlink', name => {
      if (this.roots.get(path) !== root) return;
      for (const reader of readers) this.forget(reader, name);
    }).on('ready', () => {
      if (this.roots.get(path) !== root) return;
      root.ready = true;
      for (const reader of readers) {
        this.sources.report(reader.source.id, { files: reader.files.size });
        this.settle(reader);
      }
    }).on('error', () => {
      if (this.roots.get(path) === root) this.reportError(root);
    });
  }

  private capture(reader: Reader, path: string, stats: Stats): void {
    if (this.sources.isCodexArchiveFile(path)) return;
    const { id, rule } = reader.source;
    const startup: Baseline = { identity: identity(stats), size: stats.size };
    reader.startup.set(path, startup);
    if (rule.format !== 'json' || stats.size > MAX_SNAPSHOT) return;
    // Unlike an append-only log, a JSON snapshot can be replaced in full
    // before the first async read. Retain only the IDs already complete.
    try {
      const bytes = readSessionFileSync(rule.root, path, MAX_SNAPSHOT);
      const hash = digest(bytes);
      const matches: Match[] = [];
      const saved = this.database.sessionFileCursor(id, digest(relative(rule.root, path)));
      if (saved?.signature !== reader.signature || saved.digest !== hash) {
        const base: unknown = JSON.parse(bytes.toString('utf8'));
        for (const row of snapshotRows(rule, base)) {
          const { session, turn } = matchCustom(rule, row, base);
          if (session && turn) matches.push({ key: digest(terminalId(id, session, turn)), history: true, hasAnswer: false });
        }
      }
      startup.snapshot = { digest: hash, matches };
    } catch (error) {
      // A partial JSON write has no completed snapshot yet. The normal
      // reader reports parse errors and retries once the write finishes.
      if (error instanceof SyntaxError) startup.snapshot = { digest: '', matches: [] };
    }
  }

  private reportError(root: Root): void {
    for (const { source } of root.readers) this.sources.report(source.id, { diagnostic: '无法监听会话目录，请检查目录权限' });
  }

  private stop(root: Root, keep?: Reader[]): void {
    root.ready = false;
    for (const reader of root.readers) {
      if (keep?.includes(reader)) continue;
      for (const job of reader.files.values()) {
        clearTimeout(job.retry);
        this.pending.delete(job);
      }
      reader.files.clear();
      reader.initial.clear();
      this.settle(reader);
    }
    const done = root.watcher.close().catch(() => undefined).finally(() => this.closing.delete(done));
    this.closing.add(done);
  }

  private forget(reader: Reader, path: string): void {
    reader.startup.delete(path);
    const job = reader.files.get(path);
    if (!job) return;
    clearTimeout(job.retry);
    this.pending.delete(job);
    reader.files.delete(path);
    this.settle(reader, job);
    this.sources.report(reader.source.id, { files: reader.files.size });
  }

  private observe(root: Root, path: string, stats: Stats, fromScan = false): void {
    if (!stats.isFile() || this.sources.isCodexArchiveFile(path)) return;
    for (const reader of root.readers) {
      const { source } = reader;
      const name = relative(source.rule.root, path);
      if (!matchesFile(source.rule, name)) continue;
      let job = reader.files.get(path);
      if (!job) {
        job = { reader, path, key: digest(name), startup: reader.startup.get(path), retries: 0 };
        reader.startup.delete(path);
        reader.files.set(path, job);
        if (!root.ready) reader.initial.add(job);
        this.sources.report(source.id, { files: reader.files.size });
      }
      if (!fromScan || job.observed !== this.stamp(stats)) this.enqueue(job);
    }
  }

  private stamp(stats: Stats): string {
    return `${identity(stats)}:${stats.size}:${stats.mtimeMs}`;
  }

  private async reconcile(): Promise<void> {
    for (const [path, root] of this.roots) {
      const recursive = root.readers.some(({ source }) => source.rule.pattern.startsWith('**/'));
      const visit = async (dir: string): Promise<void> => {
        if (this.roots.get(path) !== root) return;
        if (relative(dir, await realpath(dir))) return;
        for await (const item of await opendir(dir)) {
          if (this.roots.get(path) !== root) return;
          const name = join(dir, item.name);
          if (item.isDirectory() && recursive) await visit(name);
          if (item.isFile() && root.readers.some(({ source }) => matchesFile(source.rule, relative(path, name)))) {
            const stats = await lstat(name).catch(() => undefined);
            if (stats && this.roots.get(path) === root) this.observe(root, name, stats, true);
          }
        }
      };
      try { await visit(path); }
      catch { if (this.roots.get(path) === root) this.reportError(root); }
    }
  }

  private current(job: Job): boolean {
    return job.reader.files.get(job.path) === job;
  }

  private enqueue(job: Job): void {
    if (!this.current(job)) return;
    clearTimeout(job.retry);
    job.retry = undefined;
    if (job.running) { job.again = true; return; }
    this.pending.add(job);
    this.pump();
  }

  // Two custom reads at most. Yield after each chunk so large histories cannot starve Codex.
  private pump(): void {
    while (this.active.size < 2 && this.pending.size) {
      const job = this.pending.values().next().value!;
      this.pending.delete(job);
      job.running = true;
      const task = this.sync(job).catch((error: unknown) => {
        if (!this.current(job)) return;
        job.again = false;
        job.observed = undefined;
        const large = error instanceof RangeError;
        const diagnostic = large ? 'JSON 快照超过 4 MiB，已跳过'
          : error instanceof BadRequestException ? error.message : '会话文件无法读取或内容不完整，将自动重试';
        this.sources.report(job.reader.source.id, { diagnostic });
        if (!large && job.retries++ < 3) job.retry = setTimeout(() => this.enqueue(job), 200 * job.retries);
      }).finally(() => {
        job.running = false;
        this.active.delete(task);
        if (job.again && this.current(job)) this.pending.add(job);
        else if (!job.retry) this.settle(job.reader, job);
        job.again = false;
        this.pump();
      });
      this.active.add(task);
    }
  }

  private async sync(job: Job): Promise<void> {
    const { source, signature } = job.reader;
    const { rule } = source;
    const file = await openSessionFile(rule.root, job.path);
    try {
      const stats = await file.stat();
      const saved = this.database.sessionFileCursor(source.id, job.key);
      const sameRule = saved?.signature === signature;
      const continuing = sameRule && saved.identity === identity(stats);
      const cursor: SessionFileCursor = {
        signature, identity: identity(stats), size: stats.size, mtime: stats.mtimeMs, digest: '', offset: 0,
        baseline: 0,
      };
      const startup = job.startup;
      const matches: Match[] = startup?.snapshot?.matches.slice() ?? [];
      let diagnostic = '';
      const check = (row: Record<string, unknown>, base: unknown, history: boolean) => {
        const { session, turn, answer, skip } = matchCustom(rule, row, base);
        if (!session || !turn) { diagnostic = skip ?? ''; return; }
        const eventId = terminalId(source.id, session, turn);
        const key = digest(eventId);
        matches.push(history ? { key, history, hasAnswer: false }
          : { key, eventId, history, session, turn, answer, hasAnswer: Boolean(answer) });
        diagnostic = history ? '已建立历史基线' : '';
      };
      if (rule.format === 'json') {
        if (stats.size > MAX_SNAPSHOT) throw new RangeError();
        const bytes = await read(file, 0, stats.size);
        cursor.digest = digest(bytes);
        if (cursor.digest === startup?.snapshot?.digest) {
          if (matches.length) diagnostic = '已建立历史基线';
        } else if (!continuing || cursor.digest !== saved.digest) {
          const base: unknown = JSON.parse(bytes.toString('utf8'));
          for (const row of snapshotRows(rule, base)) check(row, base, !!startup && !startup.snapshot);
        }
      } else {
        if (continuing && stats.size >= saved.size && saved.digest === await anchors(file, saved.offset)
          && !(stats.size === saved.size && stats.mtimeMs !== saved.mtime)) {
          cursor.offset = saved.offset;
          cursor.baseline = saved.baseline;
        }
        if (startup) {
          cursor.baseline = startup.identity === cursor.identity && stats.size >= startup.size ? startup.size : 0;
        }
        const { bytes, skipped, partial } = await block(file, cursor.offset, stats.size);
        cursor.offset += skipped;
        const start = cursor.offset;
        const needsHeader = Object.values(rule.fields ?? {}).some(path => path.startsWith('@first.'));
        let base = bytes.length && start && needsHeader ? await firstRow(file, start) : undefined;
        let at = 0;
        for (let nl = bytes.indexOf(10); nl >= 0; nl = bytes.indexOf(10, at)) {
          const row = parseRow(bytes.subarray(at, nl));
          at = nl + 1;
          cursor.offset = start + at;
          if (!row) { diagnostic = '已跳过无效 JSONL 记录'; continue; }
          base ??= row;
          check(row, base, cursor.offset <= cursor.baseline);
          if (matches.length === 256) break;
        }
        if (cursor.offset < stats.size) {
          if (partial || (bytes.indexOf(10, at) < 0 && start + bytes.length === stats.size)) {
            diagnostic = '等待完整的 JSONL 行';
          } else job.again = true;
        }
        if (skipped) diagnostic = '已跳过超过 2 MiB 的 JSONL 记录';
        cursor.digest = await anchors(file, cursor.offset);
      }
      const after = await verifySessionFile(rule.root, job.path, file);
      if (this.stamp(after) !== this.stamp(stats)) throw new Error('会话文件在读取中变化');
      if (!this.current(job)) return;
      if (source.revision !== job.reader.source.revision) {
        job.again = true;
        return;
      }
      if (!matches.length && isDeepStrictEqual(saved, cursor)) {
        this.sources.report(source.id, { lastReadAt: new Date().toISOString(), diagnostic });
      } else this.commit(job, cursor, matches, diagnostic);
      job.startup = undefined;
      job.observed = this.stamp(stats);
      job.retries = 0;
    } finally { await file.close(); }
  }

  private commit(job: Job, cursor: SessionFileCursor, matches: Match[], diagnostic: string): void {
    const { source } = job.reader;
    let matched = false;
    let channels: string[] | undefined;
    this.database.commitSessionFile(source.id, job.key, cursor, matches, (index, enrichOnly) => {
      const match = matches[index]!;
      if (match.history) return;
      const { eventId, session, turn, answer } = match;
      if (source.notify && !enrichOnly) channels ??= this.channels.deliveryChannels();
      this.ingestion.ingest({
        source_event_id: eventId, source: 'custom-session', client: source.id,
        kind: 'completed', status: 'completed', title: `${source.rule.name} 任务已完成`,
        message: `${source.rule.name} 任务已完成`, error_code: null, metadata: { session_id: session, turn_id: turn },
      }, enrichOnly ? [] : channels ?? [], answer);
      matched = true;
    });
    const now = new Date().toISOString();
    this.sources.report(source.id, {
      lastReadAt: now, ...(matched ? { lastMatchAt: now } : {}), diagnostic,
    });
  }
}
