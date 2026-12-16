import { sanitizeFailureMessage, summarizeTask, truncateTail } from '../utils/event-text';
import { eventTiming, normalizeEventTimestamp } from '../utils/event-timing';
import type { NormalizedEvent } from '../database/database.types';
import { recordValue } from '../utils/event-record';
import { sessionRecord, stableId, type SessionRecord } from './session-record';

export interface FileState {
  identity: string;
  offset: number;
  ownerEstablished: boolean;
  sessionId: string;
  isFork: boolean;
  forkCreatedAtMs: number | null;
  ownedTurnIds: Set<string>;
  activeOwnedTurnId: string;
  taskSummary: string;
  answerSource: string;
  startedAt: string;
  startedTurnId: string;
  isSubagent: boolean;
  client: 'codex-cli' | 'codex-desktop';
}

interface ParsedTerminalEvent {
  event?: NormalizedEvent;
  answerSource: string;
  sessionId: string;
  taskSummary: string;
  isSubagent: boolean;
  client: 'codex-cli' | 'codex-desktop';
  timestampMs: number | null;
  /** Present only when a task_started record changes the active turn timing. */
  startedAt?: string;
  startedTurnId?: string;
  consumeStartedTiming?: boolean;
  /** A new user turn supersedes a provisional provider failure. */
  suppressProvisional?: boolean;
}

const sessionIdentity = (payload: Record<string, unknown>, currentClient: 'codex-cli' | 'codex-desktop' = 'codex-desktop'):
  { isSubagent: boolean; client: 'codex-cli' | 'codex-desktop' } => {
  const source = payload.source;
  const sourceObject = recordValue(source);
  const sourceText = typeof source === 'string' ? source.toLowerCase() : '';
  const threadSource = String(payload.thread_source || sourceObject.thread_source || '').toLowerCase();
  const originator = String(payload.originator || '').toLowerCase();
  const isSubagent = Boolean(sourceObject.subagent)
    || sourceText === 'subagent'
    || String(sourceObject.type || '').toLowerCase() === 'subagent'
    || String(sourceObject.kind || '').toLowerCase() === 'subagent'
    || threadSource === 'subagent';
  if (isSubagent) return { isSubagent: true, client: currentClient };
  const runtimeText = `${sourceText} ${originator}`.replace(/[_-]+/g, ' ');
  if (/\b(desktop|vscode|ide)\b/.test(runtimeText)) return { isSubagent: false, client: 'codex-desktop' };
  if (/\b(cli|tui|command line)\b/.test(runtimeText)) return { isSubagent: false, client: 'codex-cli' };
  if (threadSource === 'cli') return { isSubagent: false, client: 'codex-cli' };
  return { isSubagent: false, client: currentClient };
};

const eventKind = (type: unknown): string => {
  if (type === 'turn_complete') return 'task_complete';
  if (type === 'turn_started') return 'task_started';
  return typeof type === 'string' ? type : '';
};

const safeErrorCode = (error: Record<string, unknown>): string => {
  const info = error.codex_error_info;
  const candidate = typeof info === 'string' ? info : Object.keys(recordValue(info))[0];
  return candidate && /^[a-z0-9_.:-]{1,100}$/i.test(candidate) ? candidate : 'codex_task_failed';
};

const responseItemUserText = (item: Record<string, unknown>, payload: Record<string, unknown>): string => {
  if (item.type !== 'response_item' || payload.type !== 'message' || payload.role !== 'user') return '';
  if (!Array.isArray(payload.content)) return '';
  return payload.content
    .map((content) => recordValue(content))
    .filter((content) => content.type === 'input_text' && typeof content.text === 'string')
    .map((content) => String(content.text))
    .join('\n')
    .trim();
};

const protocolTimestampMs = (value: unknown): number | null => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.abs(value) < 100_000_000_000 ? value * 1_000 : value;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return Math.abs(numeric) < 100_000_000_000 ? numeric * 1_000 : numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const parseCodexSessionLine = (
  line: string | SessionRecord,
  currentSessionId = '',
  currentTaskSummary = '',
  currentIsSubagent = false,
  currentAnswerSource = '',
  currentClient: 'codex-cli' | 'codex-desktop' = 'codex-desktop',
  currentStartedAt = '',
  currentStartedTurnId = '',
): ParsedTerminalEvent => {
  const item = sessionRecord(line);
  const payload = recordValue(item.payload);
  if (item.type === 'session_meta') {
    const sessionId = stableId(payload.id) || stableId(payload.session_id) || currentSessionId;
    const identity = sessionIdentity({ ...item, ...payload }, currentClient);
    return { sessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource, isSubagent: identity.isSubagent, client: identity.client, timestampMs: null };
  }
  const responseUserMessage = responseItemUserText(item, payload);
  if (responseUserMessage) {
    return {
      sessionId: currentSessionId,
      taskSummary: summarizeTask(responseUserMessage) || currentTaskSummary,
      answerSource: '',
      isSubagent: currentIsSubagent,
      client: currentClient,
      timestampMs: null,
      startedAt: '',
      startedTurnId: '',
      suppressProvisional: Boolean(currentSessionId && !currentIsSubagent),
    };
  }
  if (item.type !== 'event_msg') {
    return { sessionId: currentSessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource, isSubagent: currentIsSubagent, client: currentClient, timestampMs: null };
  }
  const kind = eventKind(payload.type);
  if (kind === 'user_message') {
    return {
      sessionId: currentSessionId,
      taskSummary: summarizeTask(payload.message) || currentTaskSummary,
      answerSource: '',
      isSubagent: currentIsSubagent,
      client: currentClient,
      timestampMs: null,
      startedAt: '',
      startedTurnId: '',
      suppressProvisional: Boolean(currentSessionId && !currentIsSubagent),
    };
  }
  if (kind === 'task_started') {
    return {
      sessionId: currentSessionId,
      taskSummary: currentTaskSummary,
      answerSource: currentAnswerSource,
      isSubagent: currentIsSubagent,
      client: currentClient,
      timestampMs: null,
      startedAt: normalizeEventTimestamp(item.timestamp),
      startedTurnId: stableId(payload.turn_id),
      suppressProvisional: Boolean(currentSessionId && !currentIsSubagent),
    };
  }
  if (kind === 'agent_message') {
    const message = payload.phase !== 'commentary' && typeof payload.message === 'string'
      ? truncateTail(payload.message, 24_000) : '';
    return {
      sessionId: currentSessionId,
      taskSummary: currentTaskSummary,
      answerSource: message || currentAnswerSource,
      isSubagent: currentIsSubagent,
      client: currentClient,
      timestampMs: null,
    };
  }
  if (!['task_complete', 'turn_aborted'].includes(kind)) {
    return { sessionId: currentSessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource, isSubagent: currentIsSubagent, client: currentClient, timestampMs: null };
  }
  const turnId = stableId(payload.turn_id);
  if (!currentSessionId || !turnId || currentIsSubagent) {
    return { sessionId: currentSessionId, taskSummary: '', answerSource: '', isSubagent: currentIsSubagent, client: currentClient, timestampMs: null };
  }

  const error = recordValue(payload.error);
  const failed = kind === 'task_complete' && payload.error != null;
  const failureMessage = failed ? sanitizeFailureMessage(error.message) : '';
  const status = failed ? 'failed' : kind === 'task_complete' ? 'completed' : 'interrupted';
  const labels = {
    completed: { title: 'Codex task completed', message: 'Codex turn completed' },
    failed: { title: 'Codex task failed', message: 'Codex turn failed' },
    interrupted: { title: 'Codex task interrupted', message: 'Codex turn was interrupted' },
  } as const;
  const timestamp = typeof item.timestamp === 'string' ? Date.parse(item.timestamp) : Number.NaN;
  const terminalTimestamp = Number.isFinite(timestamp) ? timestamp : null;
  const matchesStartedTurn = currentStartedTurnId === turnId;
  const timing = eventTiming(matchesStartedTurn ? currentStartedAt : '', item.timestamp);
  return {
    sessionId: currentSessionId,
    taskSummary: '',
    isSubagent: currentIsSubagent,
    client: currentClient,
    timestampMs: terminalTimestamp,
    consumeStartedTiming: matchesStartedTurn,
    answerSource: status === 'completed'
      ? (typeof payload.last_agent_message === 'string' ? truncateTail(payload.last_agent_message, 24_000) : currentAnswerSource)
      : '',
    event: {
      source_event_id: `${currentSessionId}:${turnId}:${status}`,
      source: 'codex-session',
      client: currentClient,
      kind,
      status,
      title: labels[status].title,
      message: currentTaskSummary ? `提问：${currentTaskSummary}` : labels[status].message,
      error_code: failed ? safeErrorCode(error) : null,
      metadata: {
        thread_id: currentSessionId,
        turn_id: turnId,
        ...(currentTaskSummary ? { task_summary: currentTaskSummary } : {}),
        ...(failureMessage ? { failure_message: failureMessage } : {}),
        ...(timing ? { timing } : {}),
      },
    },
  };
};

const unchangedFileResult = (state: FileState): ParsedTerminalEvent => ({
  sessionId: state.sessionId,
  taskSummary: state.taskSummary,
  answerSource: state.answerSource,
  isSubagent: state.isSubagent,
  client: state.client,
  timestampMs: null,
});

const applyParsedFileResult = (state: FileState, parsed: ParsedTerminalEvent): void => {
  state.sessionId = parsed.sessionId;
  state.taskSummary = parsed.taskSummary;
  state.answerSource = parsed.event ? '' : parsed.answerSource;
  state.startedAt = parsed.consumeStartedTiming ? '' : parsed.startedAt ?? state.startedAt;
  state.startedTurnId = parsed.consumeStartedTiming ? '' : parsed.startedTurnId ?? state.startedTurnId;
  state.isSubagent = parsed.isSubagent;
  state.client = parsed.client;
};

export const applyCodexSessionLine = (line: string | SessionRecord, state: FileState): ParsedTerminalEvent => {
  const item = sessionRecord(line);
  const payload = recordValue(item.payload);
  if (item.type === 'session_meta') {
    if (state.ownerEstablished) return unchangedFileResult(state);
    const sessionId = stableId(payload.id) || stableId(payload.session_id);
    if (!sessionId) return unchangedFileResult(state);
    const identity = sessionIdentity({ ...item, ...payload }, state.client);
    state.ownerEstablished = true;
    state.sessionId = sessionId;
    state.isSubagent = identity.isSubagent;
    state.client = identity.client;
    state.isFork = Boolean(String(payload.forked_from_id || '').trim());
    state.forkCreatedAtMs = state.isFork
      ? protocolTimestampMs(payload.timestamp) ?? protocolTimestampMs(item.timestamp)
      : null;
    return unchangedFileResult(state);
  }
  if (!state.ownerEstablished || state.isSubagent) return unchangedFileResult(state);
  if (item.type === 'event_msg' && payload.thread_id != null && stableId(payload.thread_id) !== state.sessionId) {
    return unchangedFileResult(state);
  }

  const responseUserMessage = responseItemUserText(item, payload);
  const kind = item.type === 'event_msg' ? eventKind(payload.type) : '';
  const turnId = stableId(payload.turn_id);
  if (kind === 'item_completed') {
    // Paginated rollouts carry per-item thread/turn attribution. Only the two
    // public message variants can fill a prompt or answer. Neither is terminal.
    const message = recordValue(payload.item);
    if (!payload.thread_id || !turnId || turnId !== state.startedTurnId || !Array.isArray(message.content)) {
      return unchangedFileResult(state);
    }
    const user = message.type === 'UserMessage';
    if (!user && (message.type !== 'AgentMessage' || message.phase === 'commentary')) return unchangedFileResult(state);
    const text = message.content.map(recordValue)
      .filter(part => part.type === (user ? 'text' : 'Text') && typeof part.text === 'string')
      .map(part => part.text).join('\n').trim();
    if (!text) return unchangedFileResult(state);
    return applyCodexSessionLine({
      ...item,
      payload: { type: user ? 'user_message' : 'agent_message', message: text, turn_id: turnId },
    }, state);
  }
  if (state.isFork) {
    if (kind === 'task_started') {
      const startedAtMs = protocolTimestampMs(payload.started_at);
      const forkCreatedAtSecond = state.forkCreatedAtMs === null
        ? null
        : Math.floor(state.forkCreatedAtMs / 1_000) * 1_000;
      if (!turnId || forkCreatedAtSecond === null || startedAtMs === null || startedAtMs < forkCreatedAtSecond) {
        return unchangedFileResult(state);
      }
      state.ownedTurnIds.add(turnId);
      state.activeOwnedTurnId = turnId;
    } else if (responseUserMessage || kind === 'user_message' || kind === 'agent_message') {
      if (!state.activeOwnedTurnId || !state.ownedTurnIds.has(state.activeOwnedTurnId)) {
        return unchangedFileResult(state);
      }
    } else if (kind === 'task_complete' || kind === 'turn_aborted') {
      if (!turnId || !state.ownedTurnIds.has(turnId)) return unchangedFileResult(state);
    }
  }

  const preserveOwnedTiming = Boolean(responseUserMessage || kind === 'user_message')
    && Boolean(state.startedTurnId)
    && (state.isFork ? state.startedTurnId === state.activeOwnedTurnId : !turnId || turnId === state.startedTurnId);
  const ownedStartedAt = state.startedAt;
  const ownedStartedTurnId = state.startedTurnId;
  const parsed = parseCodexSessionLine(
    item,
    state.sessionId,
    state.taskSummary,
    state.isSubagent,
    state.answerSource,
    state.client,
    state.startedAt,
    state.startedTurnId,
  );
  applyParsedFileResult(state, parsed);
  if (preserveOwnedTiming) {
    state.startedAt = ownedStartedAt;
    state.startedTurnId = ownedStartedTurnId;
  }
  if (state.isFork && parsed.event && turnId) {
    state.ownedTurnIds.delete(turnId);
    if (state.activeOwnedTurnId === turnId) state.activeOwnedTurnId = '';
  }
  return parsed;
};

export const emptyFileState = (identity: string, offset: number): FileState => ({
  identity,
  offset,
  ownerEstablished: false,
  sessionId: '',
  isFork: false,
  forkCreatedAtMs: null,
  ownedTurnIds: new Set<string>(),
  activeOwnedTurnId: '',
  taskSummary: '',
  answerSource: '',
  startedAt: '',
  startedTurnId: '',
  isSubagent: false,
  client: 'codex-desktop',
});

/** Preview and file ingestion share the owner lock and fork-turn state machine. */
export const createCodexSessionParser = () => {
  const state = emptyFileState('', 0);
  return (line: string | SessionRecord): ParsedTerminalEvent => applyCodexSessionLine(line, state);
};
