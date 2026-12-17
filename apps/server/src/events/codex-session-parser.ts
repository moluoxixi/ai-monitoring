import { sanitizeFailureMessage, summarizeTask, truncateTail } from '../utils/event-text';
import { eventTiming, normalizeEventTimestamp } from '../utils/event-timing';
import type { NormalizedEvent } from '../database/database.types';
import { recordValue } from '../utils/event-record';
import { codexUserText, isCodexInternalMessage } from './codex-message';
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
  internalTurn: boolean;
  ignoredTurnIds: Set<string>;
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
  internalMessage?: boolean;
}

const isSubagentSource = (source: unknown): boolean => {
  const fields = recordValue(source);
  return Boolean(fields.subagent) || [source, fields.type, fields.kind]
    .some(value => typeof value === 'string' && value.toLowerCase() === 'subagent');
};

const ownerId = (payload: SessionRecord) =>
  stableId(payload.id) || stableId(payload.session_id) || stableId(payload.thread_id);

const sessionIdentity = (payload: Record<string, unknown>, currentClient: 'codex-cli' | 'codex-desktop' = 'codex-desktop'):
  { isSubagent: boolean; client: 'codex-cli' | 'codex-desktop' } => {
  const source = payload.source;
  const sourceObject = recordValue(source);
  const sourceText = typeof source === 'string' ? source.toLowerCase() : '';
  const threadSource = String(payload.thread_source || sourceObject.thread_source || '').toLowerCase();
  const originator = String(payload.originator || '').toLowerCase();
  const isSubagent = [source, payload.thread_source, sourceObject.thread_source].some(isSubagentSource);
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
const internalEvents = new Set([
  'subagent_notification', 'codex_delegation', 'developer_message', 'system_message', 'agent_notification',
]);

const safeErrorCode = (error: Record<string, unknown>): string => {
  const info = error.codex_error_info;
  const candidate = typeof info === 'string' ? info : Object.keys(recordValue(info))[0];
  return candidate && /^[a-z0-9_.:-]{1,100}$/i.test(candidate) ? candidate : 'codex_task_failed';
};

const internalRole = (payload: SessionRecord): boolean =>
  [payload.role, payload.source].some(value => typeof value === 'string'
    && ['system', 'developer', 'tool', 'subagent'].includes(value.toLowerCase()))
  || isSubagentSource(payload.source) || payload.is_synthetic === true || payload.is_injected === true
  || payload.is_internal === true;

const responseText = (payload: SessionRecord, user: boolean, type = user ? 'input_text' : 'output_text'): string => {
  if (!Array.isArray(payload.content)) return '';
  return payload.content
    .map((content) => recordValue(content))
    .filter(content => content.type === type && typeof content.text === 'string' && !internalRole(content))
    .map(content => user ? codexUserText(content.text) : content.text)
    .filter(Boolean)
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
    const sessionId = ownerId(payload) || currentSessionId;
    const identity = sessionIdentity({ ...item, ...payload }, currentClient);
    return { sessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource, isSubagent: identity.isSubagent, client: identity.client, timestampMs: null };
  }
  const prior = {
    sessionId: currentSessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource,
    isSubagent: currentIsSubagent, client: currentClient, timestampMs: null,
  };
  const response = item.type === 'response_item' && payload.type === 'message';
  const kind = item.type === 'event_msg' ? eventKind(payload.type) : '';
  if (internalEvents.has(kind) || ((response || kind === 'user_message' || kind === 'agent_message'
    || kind === 'task_started') && internalRole(payload))) {
    return { ...prior, internalMessage: true };
  }
  if ((response && payload.role === 'user') || kind === 'user_message') {
    const text = response ? responseText(payload, true) : codexUserText(payload.message);
    const taskSummary = summarizeTask(text);
    const hasImage = Array.isArray(payload.content)
      && payload.content.some(part => recordValue(part).type === 'input_image');
    if (!taskSummary && !hasImage) return { ...prior, internalMessage: true };
    return {
      ...prior,
      taskSummary,
      timestampMs: protocolTimestampMs(item.timestamp),
      answerSource: '',
      startedAt: '',
      startedTurnId: '',
      suppressProvisional: Boolean(currentSessionId && !currentIsSubagent),
    };
  }
  if (kind === 'task_started') {
    const started = protocolTimestampMs(item.timestamp) ?? protocolTimestampMs(payload.started_at);
    return {
      ...prior,
      timestampMs: started,
      startedAt: normalizeEventTimestamp(started),
      startedTurnId: stableId(payload.turn_id),
      suppressProvisional: Boolean(currentSessionId && !currentIsSubagent),
    };
  }
  if (kind === 'agent_message' || (response && payload.role === 'assistant' && payload.phase === 'final_answer')) {
    const message = response ? responseText(payload, false) : payload.message;
    if (typeof message !== 'string' || !message || payload.phase === 'commentary') return prior;
    if (isCodexInternalMessage(message)) return { ...prior, internalMessage: true };
    return { ...prior, answerSource: truncateTail(message, 24_000) };
  }
  if (!['task_complete', 'turn_aborted'].includes(kind)) return prior;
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
  const terminalTimestamp = protocolTimestampMs(item.timestamp) ?? protocolTimestampMs(payload.completed_at);
  const matchesStartedTurn = currentStartedTurnId === turnId;
  const timing = eventTiming(matchesStartedTurn ? currentStartedAt : '', terminalTimestamp);
  const internalAnswer = isCodexInternalMessage(payload.last_agent_message);
  const answer = !internalAnswer && typeof payload.last_agent_message === 'string' && payload.last_agent_message.trim()
    ? truncateTail(payload.last_agent_message, 24_000) : currentAnswerSource;
  if (internalRole(payload) || (internalAnswer && !currentTaskSummary && !currentAnswerSource)) {
    return { ...prior, internalMessage: true };
  }
  return {
    sessionId: currentSessionId,
    taskSummary: '',
    isSubagent: currentIsSubagent,
    client: currentClient,
    timestampMs: terminalTimestamp,
    consumeStartedTiming: matchesStartedTurn,
    answerSource: status === 'completed' ? answer : '',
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

const clearTurn = (state: FileState): void => {
  state.taskSummary = '';
  state.answerSource = '';
  state.startedAt = '';
  state.startedTurnId = '';
  state.internalTurn = false;
};

export const applyCodexSessionLine = (line: string | SessionRecord, state: FileState): ParsedTerminalEvent => {
  const item = sessionRecord(line);
  const payload = recordValue(item.payload);
  if (item.type === 'session_meta') {
    if (state.ownerEstablished) return unchangedFileResult(state);
    const sessionId = ownerId(payload);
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
  if (payload.thread_id != null && stableId(payload.thread_id) !== state.sessionId) {
    return unchangedFileResult(state);
  }

  const response = item.type === 'response_item' && payload.type === 'message';
  const responseUserMessage = response && payload.role === 'user';
  const kind = item.type === 'event_msg' ? eventKind(payload.type) : '';
  const turnId = stableId(payload.turn_id);
  const terminal = kind === 'task_complete' || kind === 'turn_aborted';
  if (terminal && !turnId) return unchangedFileResult(state);
  if (kind === 'task_started' && turnId && internalRole(payload)) state.ignoredTurnIds.add(turnId);
  if (turnId && state.ignoredTurnIds.has(turnId)) return unchangedFileResult(state);
  if (kind === 'item_completed') {
    // Paginated rollouts carry per-item thread/turn attribution. Only the two
    // public message variants can fill a prompt or answer. Neither is terminal.
    const message = recordValue(payload.item);
    if (!payload.thread_id || !turnId || turnId !== state.startedTurnId || !Array.isArray(message.content)) {
      return unchangedFileResult(state);
    }
    const user = message.type === 'UserMessage';
    if (!user && (message.type !== 'AgentMessage' || message.phase === 'commentary')) return unchangedFileResult(state);
    const text = responseText(message, user, user ? 'text' : 'Text');
    if (!text && !user) return unchangedFileResult(state);
    return applyCodexSessionLine({
      ...item,
      payload: { type: user ? 'user_message' : 'agent_message', message: text, turn_id: turnId,
        is_injected: internalRole(message) || internalRole(payload) },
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
    } else if (response || kind === 'user_message' || kind === 'agent_message' || internalEvents.has(kind)) {
      if (!state.activeOwnedTurnId || !state.ownedTurnIds.has(state.activeOwnedTurnId)) {
        return unchangedFileResult(state);
      }
    } else if (terminal) {
      if (!turnId || !state.ownedTurnIds.has(turnId)) return unchangedFileResult(state);
    }
  }

  if (kind === 'task_started' && state.startedTurnId && state.startedTurnId !== turnId) {
    clearTurn(state);
  }
  const userMessage = responseUserMessage || kind === 'user_message';
  const preserveOwnedTiming = userMessage
    && Boolean(state.startedTurnId)
    && (state.isFork ? state.startedTurnId === state.activeOwnedTurnId : !turnId || turnId === state.startedTurnId);
  const ownedStartedAt = state.startedAt;
  const ownedStartedTurnId = state.startedTurnId;
  const otherTurn = terminal && !!state.startedTurnId && turnId !== state.startedTurnId;
  const parsed = parseCodexSessionLine(
    item,
    state.sessionId,
    otherTurn ? '' : state.taskSummary,
    state.isSubagent,
    otherTurn ? '' : state.answerSource,
    state.client,
    state.startedAt,
    state.startedTurnId,
  );
  // Runtime context and receipts may be interleaved with a real prompt.
  // Ignore them without erasing that prompt, its timing or the final answer.
  if (!terminal && parsed.internalMessage) {
    if (!state.taskSummary) state.internalTurn = true;
    return unchangedFileResult(state);
  }
  if (userMessage) state.internalTurn = false;
  const skip = terminal && (parsed.internalMessage || (!otherTurn && state.internalTurn));
  if (skip && turnId) state.ignoredTurnIds.add(turnId);
  if (skip && !otherTurn) {
    clearTurn(state);
  } else if (!otherTurn) {
    applyParsedFileResult(state, parsed);
  }
  if (preserveOwnedTiming) {
    state.startedAt = ownedStartedAt;
    state.startedTurnId = ownedStartedTurnId;
  }
  if (state.isFork && terminal && turnId) {
    state.ownedTurnIds.delete(turnId);
    if (state.activeOwnedTurnId === turnId) state.activeOwnedTurnId = '';
  }
  return skip ? unchangedFileResult(state) : parsed;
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
  internalTurn: false,
  ignoredTurnIds: new Set<string>(),
  isSubagent: false,
  client: 'codex-desktop',
});

/** Preview and file ingestion share the owner lock and fork-turn state machine. */
export const createCodexSessionParser = () => {
  const state = emptyFileState('', 0);
  return (line: string | SessionRecord): ParsedTerminalEvent => applyCodexSessionLine(line, state);
};
