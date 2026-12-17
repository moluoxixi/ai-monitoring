import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { applyCodexSessionLine, emptyFileState, type FileState } from '../events/codex-session-parser';
import { sessionRecord } from '../events/session-record';
import { openSessionFile, verifySessionFile } from '../session-sources/safe-file';
import { recordValue } from '../utils/event-record';
import { cleanAnswerText, parseHeartbeatResult, sanitizeFailureMessage } from '../utils/event-text';
import { normalizeEventTimestamp } from '../utils/event-timing';
import { compressedHistory, InvalidCompressedHistory, readHistoryLines, readRange } from './codex-history-reader';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const identity = (stats: Stats) => [stats.dev, stats.ino, stats.birthtimeMs].join(':');
const modified = (stats: Stats) => normalizeEventTimestamp(stats.mtimeMs);

export const validId = (id: string) => /^[\w.:-]{1,512}$/.test(id)
  && !/^(?:\.{1,2}|unknown(?:-.+)?|transport|null|undefined)$/i.test(id);

interface AnswerLocation {
  offset: number;
  length: number;
  digest: string;
}

export interface IndexedTask {
  turn_id: string;
  status: 'completed' | 'failed' | 'interrupted' | 'running';
  task_summary: string;
  created_at: string;
  failure_message: string;
  error_code: string | null;
  answer?: AnswerLocation;
}

export interface IndexedFile {
  root: string;
  path: string;
  stats: Stats;
  parser: FileState;
  timestamp: string;
  tasks: Map<string, IndexedTask>;
  anchor: string;
  pending?: AnswerLocation;
  oversized: boolean;
  diagnostic?: string;
}

export const unchanged = (file: IndexedFile, stats: Stats) =>
  identity(stats) === file.parser.identity && stats.size === file.stats.size
  && stats.mtimeMs === file.stats.mtimeMs && stats.ctimeMs === file.stats.ctimeMs;

// Check the original owner and the last observed bytes before resuming an append.
async function fingerprint(handle: FileHandle, size: number): Promise<string> {
  if (size <= 8192) return digest(await readRange(handle, 0, size));
  return digest(Buffer.concat([await readRange(handle, 0, 4096), await readRange(handle, size - 4096, 4096)]));
}

function parseLine(file: IndexedFile, bytes: Buffer, offset: number): boolean {
  const parser = file.parser;
  // The first session_meta locks ownership. No child row can become public.
  if (parser.isSubagent) return true;
  const row = sessionRecord(bytes.toString('utf8'));
  if (!row.type) return false;
  const hadOwner = parser.ownerEstablished;
  const previous = parser.answerSource;
  const result = applyCodexSessionLine(row, parser);
  if (parser.isSubagent || !parser.ownerEstablished) return true;
  if (!hadOwner) file.timestamp = normalizeEventTimestamp(row.timestamp) || normalizeEventTimestamp(recordValue(row.payload).timestamp);
  const location = () => ({ offset, length: bytes.length, digest: digest(bytes) });
  if (result.event) {
    const { metadata, status, error_code } = result.event;
    const turn = metadata.turn_id;
    if (typeof turn === 'string' && validId(turn)
      && (status === 'completed' || status === 'interrupted' || status === 'failed')) {
      const existing = file.tasks.get(turn);
      const heartbeat = parser.client === 'codex-desktop' && parseHeartbeatResult(result.answerSource);
      const summary = heartbeat ? heartbeat.automationId : metadata.task_summary;
      const answer = result.answerSource && previous === result.answerSource && file.pending
        ? file.pending : result.answerSource ? location() : undefined;
      file.tasks.set(turn, {
        turn_id: turn, status, error_code,
        task_summary: typeof summary === 'string' ? cleanAnswerText(summary) : existing?.task_summary || '',
        created_at: normalizeEventTimestamp(result.timestampMs) || modified(file.stats),
        failure_message: sanitizeFailureMessage(metadata.failure_message),
        answer: status === 'completed' ? answer ?? existing?.answer : undefined,
      });
    }
  }
  if (parser.answerSource !== previous) file.pending = parser.answerSource ? location() : undefined;
  return true;
}

/** A history cursor belongs only to this in-memory index. It cannot move a watcher cursor. */
export async function indexFile(
  root: string, path: string, previous: IndexedFile | undefined, current: () => boolean,
): Promise<IndexedFile> {
  const handle = await openSessionFile(root, path);
  try {
    const stats = await handle.stat();
    if (stats.nlink !== 1) throw new Error('无法确认会话文件归属');
    const compressed = compressedHistory(path);
    const append = !compressed && previous && identity(stats) === previous.parser.identity && stats.size > previous.stats.size
      && previous.anchor === await fingerprint(handle, previous.stats.size);
    const empty = (): IndexedFile => ({
      root, path, stats, parser: emptyFileState(identity(stats), 0),
      timestamp: '', tasks: new Map(), anchor: '', oversized: false,
    });
    let file: IndexedFile = previous && append ? {
      ...previous, stats, tasks: new Map(previous.tasks),
      parser: { ...previous.parser, ownedTurnIds: new Set(previous.parser.ownedTurnIds),
        ignoredTurnIds: new Set(previous.parser.ignoredTurnIds) },
    } : empty();
    try {
      const result = await readHistoryLines(handle, stats.size, compressed, current,
        (bytes, offset) => parseLine(file, bytes, offset),
        append && previous ? { offset: previous.parser.offset, size: previous.stats.size } : undefined);
      file.parser.offset = result.offset;
      file.oversized ||= result.oversized;
    } catch (error) {
      // Even a truncated frame may have yielded valid rows. Discard all of
      // them and remember the failed snapshot to avoid decoding it per page.
      if (!(error instanceof InvalidCompressedHistory)) throw error;
      file = { ...empty(), diagnostic: error.message };
    }
    if (!compressed) file.anchor = await fingerprint(handle, stats.size);
    const after = await verifySessionFile(root, path, handle);
    if (!current() || after.nlink !== 1 || after.size < stats.size
      || ((compressed || after.size === stats.size) && !unchanged(file, after))) throw new Error('会话文件已更改');
    return file;
  } finally {
    await handle.close();
  }
}

/** Decode only the answer rows for a requested page. The offsets never come from the caller. */
export async function readAnswers(
  file: IndexedFile, tasks: IndexedTask[], current: () => boolean,
): Promise<Map<IndexedTask, string>> {
  const answers = new Map<IndexedTask, string>();
  if (!tasks.some(task => task.answer)) return answers;
  const { root } = file;
  const handle = await openSessionFile(root, file.path);
  try {
    const decode = (task: IndexedTask, bytes: Buffer) => {
      if (bytes.length !== task.answer?.length || digest(bytes) !== task.answer.digest) throw new Error('会话内容已更改');
      // Ownership (including fork boundaries) was checked during indexing. Use
      // the shared decoder for public message variants, never return raw JSON.
      const parser = emptyFileState('', 0);
      parser.ownerEstablished = true;
      parser.sessionId = file.parser.sessionId;
      parser.client = file.parser.client;
      parser.startedTurnId = task.turn_id;
      const { answerSource } = applyCodexSessionLine(bytes.toString('utf8'), parser);
      const heartbeat = parser.client === 'codex-desktop' && parseHeartbeatResult(answerSource);
      answers.set(task, cleanAnswerText(heartbeat ? heartbeat.message : answerSource));
    };
    const compressed = compressedHistory(file.path);
    if (compressed) {
      if (!unchanged(file, await handle.stat())) throw new Error('会话文件已更改');
      // One sequential decode per file and page. Keep only the requested
      // answers, never a temporary uncompressed rollout or a full text cache.
      const wanted = tasks.filter(task => task.answer).sort((a, b) => a.answer!.offset - b.answer!.offset);
      let next = 0;
      await readHistoryLines(handle, file.stats.size, true, current, (bytes, offset) => {
        while (wanted[next]?.answer?.offset === offset) decode(wanted[next++]!, bytes);
        return true;
      });
      if (next !== wanted.length) throw new Error('会话内容已更改');
    } else {
      for (const task of tasks) {
        const ref = task.answer;
        if (!ref) continue;
        if (!current()) throw new Error('会话来源已更改');
        decode(task, await readRange(handle, ref.offset, ref.length));
      }
    }
    const stats = await verifySessionFile(root, file.path, handle);
    if (!current() || stats.nlink !== 1 || identity(stats) !== file.parser.identity
      || (compressed && !unchanged(file, stats))) throw new Error('会话文件已更改');
    return answers;
  } finally {
    await handle.close();
  }
}
