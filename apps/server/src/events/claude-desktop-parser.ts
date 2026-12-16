import { scopedSourceEventId } from './event-normalizer';
import { sanitizeFailureMessage, summarizeTask, truncateTail } from '../utils/event-text';
import type { NormalizedEvent } from '../database/database.types';
import { recordValue } from '../utils/event-record';
import { sessionRecord, stableId, type SessionRecord } from './session-record';

const contentText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('\n');
  if (value === null || typeof value !== 'object') return '';
  const record = recordValue(value);
  if (['thinking', 'tool_use', 'tool_result'].includes(String(record.type))) return '';
  if (record.type === 'text' && typeof record.text === 'string') return record.text;
  // Traverse only known transcript containers; arbitrary fields such as
  // private thinking payloads must not become notification content.
  for (const key of ['content', 'text', 'message']) {
    const text = contentText(record[key]);
    if (text) return text;
  }
  return '';
};

const textValue = (value: unknown, limit = 24_000): string => {
  const text = contentText(value).replace(/\s+/g, ' ').trim();
  return text ? truncateTail(text, limit) : '';
};

const isSyntheticUserRecord = (item: Record<string, unknown>): boolean =>
  item.tool_use_result !== undefined
  || item.parent_tool_use_id !== undefined
  || item.isReplay === true
  || item.is_replay === true
  || item.isSynthetic === true
  || item.is_synthetic === true;

export interface ClaudeDesktopTranscriptResult {
  sessionId: string;
  taskSummary: string;
  answerSource: string;
  desktopTranscript: boolean;
  cwd: string;
  suppressProvisional?: boolean;
  terminalIdentity?: string;
  terminalTimestampMs?: number;
  event?: NormalizedEvent;
}

export const claudeDesktopTerminalEventId = (
  kind: 'assistant' | 'system',
  stableId: string,
  status: 'completed' | 'failed',
): string => `claude-desktop:${kind}:${stableId}:${status}`;

const transcriptTimestampMs = (value: unknown): number | undefined => {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

export const parseClaudeDesktopTranscriptLine = (
  line: string | SessionRecord,
  currentSessionId = '',
  currentTaskSummary = '',
  currentAnswerSource = '',
  currentDesktopTranscript = false,
  currentCwd = '',
): ClaudeDesktopTranscriptResult => {
  const item = sessionRecord(line);
  if (item.isSidechain === true) {
    return {
      sessionId: currentSessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource,
      desktopTranscript: currentDesktopTranscript, cwd: currentCwd,
    };
  }
  const desktopTranscript = currentDesktopTranscript || item.entrypoint === 'claude-desktop-3p';
  const sessionId = stableId(item.sessionId) || stableId(item.session_id) || currentSessionId;
  const cwd = typeof item.cwd === 'string' && item.cwd.trim() ? item.cwd.trim() : currentCwd;
  if (!desktopTranscript) {
    return { sessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource, desktopTranscript, cwd };
  }

  if (item.type === 'user') {
    const message = recordValue(item.message);
    const origin = recordValue(item.origin);
    const promptContent = !Array.isArray(message.content)
      || message.content.some((part) => recordValue(part).type === 'text');
    const humanPrompt = message.role === 'user'
      && !isSyntheticUserRecord(item)
      && (origin.kind === 'human' || origin.kind === undefined)
      && promptContent;
    const summary = humanPrompt ? summarizeTask(textValue(message.content, 2_000)) : '';
    if (!summary) {
      return { sessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource, desktopTranscript, cwd };
    }
    return {
      sessionId,
      taskSummary: summary,
      answerSource: '',
      desktopTranscript,
      cwd,
      suppressProvisional: Boolean(sessionId),
    };
  }

  if (item.type === 'assistant') {
    const message = recordValue(item.message);
    if (message.role !== 'assistant') {
      return { sessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource, desktopTranscript, cwd };
    }
    const answer = textValue(message.content) || currentAnswerSource;
    if (String(message.stop_reason || '').toLowerCase() !== 'end_turn') {
      return { sessionId, taskSummary: currentTaskSummary, answerSource: answer, desktopTranscript, cwd };
    }
    if (!answer) {
      return { sessionId, taskSummary: currentTaskSummary, answerSource: '', desktopTranscript, cwd };
    }
    const turnId = stableId(message.id) || stableId(item.uuid);
    const terminalIdentity = turnId
      ? claudeDesktopTerminalEventId('assistant', turnId, 'completed')
      : '';
    if (!sessionId || !turnId) {
      return { sessionId, taskSummary: currentTaskSummary, answerSource: answer, desktopTranscript, cwd };
    }
    return {
      sessionId,
      taskSummary: currentTaskSummary,
      answerSource: answer,
      desktopTranscript,
      cwd,
      terminalIdentity,
      terminalTimestampMs: transcriptTimestampMs(item.timestamp),
      event: {
        source_event_id: scopedSourceEventId('claude-desktop', 'claude-desktop', terminalIdentity),
        source: 'claude-desktop',
        client: 'claude-desktop',
        kind: 'assistant',
        status: 'completed',
        title: 'Claude Desktop task completed',
        message: 'Claude Desktop task completed',
        error_code: null,
        metadata: {
          session_id: sessionId,
          turn_id: turnId,
          ...(cwd ? { cwd } : {}),
          ...(currentTaskSummary ? { task_summary: currentTaskSummary } : {}),
          ...(answer ? { answer_source: answer } : {}),
        },
      },
    };
  }

  if (item.type === 'system' && item.subtype === 'api_error') {
    const error = recordValue(item.error);
    const failureMessage = sanitizeFailureMessage(textValue(error.message || item.error), true);
    const turnId = stableId(item.uuid);
    const terminalIdentity = turnId
      ? claudeDesktopTerminalEventId('system', turnId, 'failed')
      : '';
    if (!sessionId || !turnId) {
      return { sessionId, taskSummary: currentTaskSummary, answerSource: '', desktopTranscript, cwd };
    }
    return {
      sessionId,
      taskSummary: currentTaskSummary,
      answerSource: '',
      desktopTranscript,
      cwd,
      terminalIdentity,
      terminalTimestampMs: transcriptTimestampMs(item.timestamp),
      event: {
        source_event_id: scopedSourceEventId('claude-desktop', 'claude-desktop', terminalIdentity),
        source: 'claude-desktop',
        client: 'claude-desktop',
        kind: 'api_error',
        status: 'failed',
        title: 'Claude Desktop task failed',
        message: failureMessage || 'Claude Desktop task failed',
        error_code: 'claude_desktop_api_error',
        metadata: {
          session_id: sessionId,
          turn_id: turnId,
          ...(cwd ? { cwd } : {}),
          ...(currentTaskSummary ? { task_summary: currentTaskSummary } : {}),
          ...(failureMessage ? { failure_message: failureMessage } : {}),
        },
      },
    };
  }

  return { sessionId, taskSummary: currentTaskSummary, answerSource: currentAnswerSource, desktopTranscript, cwd };
};
