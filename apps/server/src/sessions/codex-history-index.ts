import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { canonicalSessionPath } from '../session-sources/safe-file';
import { matchesFile } from '../session-sources/session-rule';
import type { SessionRule } from '../session-sources/session-source.types';
import { cleanAnswerText, truncateText } from '../utils/event-text';
import { normalizeEventTimestamp } from '../utils/event-timing';
import { indexFile, unchanged, validId, type IndexedFile, type IndexedTask } from './codex-history-file';
import { compressedHistory } from './codex-history-reader';

export interface SessionSummary {
  thread_id: string;
  client: 'codex-cli' | 'codex-desktop';
  updated_at: string;
  task_count: number;
  latest_status: IndexedTask['status'] | null;
  task_summary: string;
}

export interface TaskEntry {
  task: IndexedTask;
  file: IndexedFile;
}

export interface Thread {
  summary: SessionSummary;
  entries: TaskEntry[];
}

// A truncated copy may retain the terminal but lose the matching prompt or
// answer. Keep the selected answer's offset paired with its original file.
function mergeTurn(prior: TaskEntry | undefined, next: TaskEntry): TaskEntry {
  if (!prior) return next;
  const [latest, earlier] = next.task.created_at > prior.task.created_at ? [next, prior] : [prior, next];
  if (latest.file.parser.client !== earlier.file.parser.client || latest.task.status !== earlier.task.status) return latest;
  // For byte-identical answers prefer random access to a plain copy.
  const preferPlain = latest.task.answer && latest.task.answer.digest === earlier.task.answer?.digest
    && compressedHistory(latest.file.path) && !compressedHistory(earlier.file.path);
  const answer = latest.task.answer && !preferPlain ? latest : earlier;
  return {
    file: answer.file,
    task: {
      ...latest.task,
      answer: answer.task.answer,
      task_summary: latest.task.task_summary || earlier.task.task_summary,
      failure_message: latest.task.failure_message || earlier.task.failure_message,
    },
  };
}

function group(threadId: string, files: IndexedFile[]): Thread {
  const turns = new Map<string, TaskEntry>();
  const first = files[0]!;
  for (const file of files) {
    for (const task of file.tasks.values()) {
      turns.set(task.turn_id, mergeTurn(turns.get(task.turn_id), { file, task }));
    }
  }
  for (const file of files) {
    const { startedTurnId, startedAt, taskSummary, internalTurn } = file.parser;
    if (!internalTurn && validId(startedTurnId) && !turns.has(startedTurnId)) {
      turns.set(startedTurnId, { file, task: {
        turn_id: startedTurnId, status: 'running', task_summary: cleanAnswerText(taskSummary),
        created_at: startedAt || normalizeEventTimestamp(file.stats.mtimeMs), error_code: null, failure_message: '',
      } });
    }
  }
  // Reverse insertion order also orders multiple turns in one timestamp-less rollout.
  const entries = [...turns.values()].reverse().sort((a, b) => b.task.created_at.localeCompare(a.task.created_at));
  const latest = entries[0];
  return {
    summary: {
      thread_id: threadId,
      client: (latest?.file ?? first).parser.client,
      updated_at: latest?.task.created_at || first.timestamp || normalizeEventTimestamp(first.stats.mtimeMs),
      task_count: entries.length,
      latest_status: latest?.task.status ?? null,
      task_summary: truncateText(latest?.task.task_summary || cleanAnswerText(first.parser.taskSummary), 180),
    },
    entries,
  };
}

type DiscoveredFiles = Map<string, { root: string; stats: Stats }>;

/** One on-demand scan per source revision. Never start a watcher or schedule delivery work. */
export class CodexHistoryIndex {
  private readonly files = new Map<string, IndexedFile>();
  private scanning?: Promise<void>;
  private grouped?: Thread[];
  private initial = true;
  diagnostic = '';

  constructor(
    private readonly rule: SessionRule,
    readonly current: () => boolean,
    private readonly archive?: string,
  ) {}

  private async discover(root: string, directory: string, found: DiscoveredFiles): Promise<void> {
    if (!this.current()) return;
    const { pattern } = this.rule;
    let entries: Dirent[];
    try {
      const [stat, canonical] = await Promise.all([lstat(directory), realpath(directory)]);
      if (!stat.isDirectory() || !canonicalSessionPath(root, directory, canonical)) throw new Error();
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (directory === this.archive && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.diagnostic = directory === root ? 'Codex 会话目录不可用，请检查路径与授权' : '部分会话目录不可用';
      return;
    }
    for (let i = 0; i < entries.length && this.current(); i += 16) {
      const pending: Promise<void>[] = [];
      for (const entry of entries.slice(i, i + 16)) {
        const path = join(directory, entry.name);
        if (entry.isDirectory() && pattern.startsWith('**/')) await this.discover(root, path, found);
        else if (entry.isFile()) {
          // Only history accepts the compressed form of an authorized JSONL
          // name. Use the actual path for every filesystem and identity check.
          const name = relative(root, path);
          if (name.length > 4096 || !matchesFile(this.rule, compressedHistory(name) ? name.slice(0, -4) : name)) continue;
          pending.push(lstat(path).then(stats => {
            if (stats.isFile() && stats.nlink === 1) found.set(path, { root, stats });
          }).catch(() => { this.diagnostic = '部分会话文件暂时无法读取'; }));
        }
      }
      await Promise.all(pending);
    }
  }

  private async scan(): Promise<void> {
    const { root } = this.rule;
    const found: DiscoveredFiles = new Map();
    this.diagnostic = '';
    await this.discover(root, root, found);
    if (this.archive) await this.discover(this.archive, this.archive, found);
    for (const path of this.files.keys()) {
      if (found.has(path)) continue;
      this.files.delete(path);
      this.grouped = undefined;
    }
    const changed = [...found].filter(([path, { stats }]) => {
      const cached = this.files.get(path);
      return !cached || !unchanged(cached, stats);
    }).sort((a, b) => b[1].stats.mtimeMs - a[1].stats.mtimeMs || a[0].localeCompare(b[0]));
    for (let i = 0; i < changed.length && this.current(); i += 2) {
      await Promise.all(changed.slice(i, i + 2).map(async ([path, location]) => {
        try {
          const file = await indexFile(location.root, path, this.files.get(path), this.current);
          if (this.current()) this.files.set(path, file);
        } catch {
          this.files.delete(path);
          this.diagnostic = '部分会话文件暂时无法读取';
        }
        this.grouped = undefined;
      }));
    }
    const files = [...this.files.values()];
    this.diagnostic ||= files.find(file => file.diagnostic)?.diagnostic ?? '';
    if (!this.diagnostic && files.some(file => file.oversized)) this.diagnostic = '已跳过超过 8 MiB 的单条记录';
  }

  async view(threadId?: string): Promise<{ threads: Thread[]; indexing: boolean }> {
    this.scanning ??= this.scan().finally(() => {
      this.initial = false;
      this.scanning = undefined;
    });
    if (this.initial && !threadId) {
      // Very large cold archives must not block the dashboard. Serve completed
      // files first and coalesce follow-up page requests with the ongoing scan.
      let timer: NodeJS.Timeout | undefined;
      const budget = new Promise<void>(resolve => { timer = setTimeout(resolve, 400); });
      try { await Promise.race([this.scanning, budget]); } finally { clearTimeout(timer); }
    } else if (!this.initial || ![...this.files.values()].some(file => file.parser.sessionId === threadId)) {
      await this.scanning;
    }
    this.grouped ??= this.groupThreads();
    const threads = threadId ? this.grouped.filter(row => row.summary.thread_id === threadId) : this.grouped;
    return { threads, indexing: !!this.scanning };
  }

  private groupThreads(): Thread[] {
    const groups = new Map<string, IndexedFile[]>();
    for (const file of this.files.values()) {
      const { sessionId, isSubagent, ownerEstablished } = file.parser;
      if (!ownerEstablished || isSubagent || !validId(sessionId)) continue;
      const group = groups.get(sessionId) ?? [];
      group.push(file);
      groups.set(sessionId, group);
    }
    const threads = [...groups].map(([id, files]) => group(id, files));
    threads.sort((a, b) => b.summary.updated_at.localeCompare(a.summary.updated_at)
      || a.summary.thread_id.localeCompare(b.summary.thread_id));
    return threads;
  }
}
