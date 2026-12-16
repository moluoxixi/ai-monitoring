import type { NormalizedEvent } from '../database/database.types';
import { scopedSourceEventId } from './event-normalizer';

type Terminal = Pick<NormalizedEvent, 'source_event_id' | 'source' | 'client' | 'kind' | 'status' | 'metadata'>;

const validId = (id: unknown): id is string => typeof id === 'string'
  && /^[a-z0-9._-]{1,200}$/i.test(id)
  && !/^(?:unknown(?:-.+)?|transport|null|undefined)$/i.test(id);

/**
 * Only join a file terminal to the exact envelopes emitted by the Codex
 * multiplexer and App Server proxy. In particular, a matching thread alone,
 * an API error during a turn, or a manually supplied event ID is insufficient.
 */
export function codexTerminalKeys(event: Terminal): { keys: string[]; fallback: string } | undefined {
  const { source_event_id: id, client, source, status, kind, metadata } = event;
  if (!['codex-cli', 'codex-desktop'].includes(client) || !['completed', 'failed', 'interrupted'].includes(status)
    || metadata.manual || metadata.terminal === false || metadata.notification_state === 'diagnostic') return;
  const { thread_id: thread, turn_id: turn } = metadata;
  if (!validId(thread) || !validId(turn)) return;
  const file = `${thread}:${turn}:${status}`;
  // Older file keys omitted the client. Use a client-specific fallback only
  // if the other runtime already owns that key, never an HTTP producer key.
  const fallback = `codex-file:${client}:${file}`;
  const keys = [file, fallback];
  const proxy = `${thread}:${turn}:${turn}:${status}`;
  if (source === 'codex-session') {
    if (!keys.includes(id) || kind !== (status === 'interrupted' ? 'turn_aborted' : 'task_complete')) return;
    if (client === 'codex-desktop') return { keys, fallback };
  } else if (client !== 'codex-cli') {
    return;
  } else if (kind === 'agent-turn-complete' && status === 'completed') {
    if (!['codex', 'codex-notify'].includes(source) || id !== scopedSourceEventId(source, client, file)) return;
  } else if (kind !== status || !['codex', 'codex-app-server'].includes(source)
    || id !== scopedSourceEventId(source, client, proxy)) return;

  keys.push(scopedSourceEventId('codex', client, proxy), scopedSourceEventId('codex-app-server', client, proxy));
  if (status === 'completed') keys.push(scopedSourceEventId('codex', client, file), scopedSourceEventId('codex-notify', client, file));
  return { keys, fallback };
}
