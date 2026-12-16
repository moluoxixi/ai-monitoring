import { summarizeTask, truncateTail } from '../utils/event-text';
import type { NormalizedEvent } from '../database/database.types';
import { recordValue } from '../utils/event-record';
import { sessionRecord, stableId, type SessionRecord } from './session-record';

export type QoderClient = 'qoder-cli' | 'qoder-desktop' | 'qoder-quest';

interface ParsedQoderLine {
  event?: NormalizedEvent;
  answerSource: string;
  sessionId: string;
  turnId: string;
  taskSummary: string;
  cwd: string;
  client: QoderClient | null;
}

export interface QoderDesktopCompletion {
  sessionId: string;
  completionId: string;
  client: 'qoder-desktop' | 'qoder-quest';
}

export const normalizedPath = (path: string): string => path.replace(/\\/g, '/').toLowerCase();
const isQuestSession = (sessionId: string): boolean => {
  const normalized = sessionId.toLowerCase();
  return normalized.endsWith('.session.execution') || normalized.includes('blank_session_quest');
};

const contentText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  const item = recordValue(value);
  const type = String(item.type || '').toLowerCase();
  if (['thinking', 'tool_use', 'tool_result'].includes(type)) return '';
  if (type === 'text' && typeof item.text === 'string') return item.text;
  for (const key of ['content', 'text', 'message']) {
    const text = contentText(item[key]);
    if (text) return text;
  }
  return '';
};

const hasContentType = (value: unknown, expected: string): boolean => {
  if (Array.isArray(value)) return value.some((item) => hasContentType(item, expected));
  if (!value || typeof value !== 'object') return false;
  const item = recordValue(value);
  if (String(item.type || '').toLowerCase() === expected) return true;
  return hasContentType(item.content, expected);
};

const inferClient = (
  path: string,
  item: Record<string, unknown>,
  sessionId: string,
  current: QoderClient | null,
): QoderClient | null => {
  if (isQuestSession(sessionId)) return 'qoder-quest';
  if (String(item.entrypoint || '').toLowerCase() === 'cli') return 'qoder-cli';
  if (normalizedPath(path).includes('/transcript/')) return 'qoder-desktop';
  return current;
};

const timestampKey = (value: unknown): string => {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};

export const completionEvent = (
  client: QoderClient,
  sessionId: string,
  completionId: string,
  taskSummary: string,
  prefix = 'qoder-session',
  cwd = '',
): NormalizedEvent => ({
  source_event_id: `${prefix}:${sessionId}:${completionId}`,
  source: 'qoder',
  client,
  kind: 'end_turn',
  status: 'completed',
  title: 'Qoder task completed',
  message: taskSummary ? `提问：${taskSummary}` : 'Qoder turn completed',
  error_code: null,
  metadata: {
    session_id: sessionId,
    turn_id: completionId,
    ...(taskSummary ? { task_summary: taskSummary } : {}),
    ...(cwd ? { cwd } : {}),
  },
});

export const parseQoderSessionLine = (
  line: string | SessionRecord,
  path: string,
  currentSessionId = '',
  currentTaskSummary = '',
  currentClient: QoderClient | null = null,
  currentAnswerSource = '',
  currentTurnId = '',
  currentCwd = '',
): ParsedQoderLine => {
  const item = sessionRecord(line);
  const sessionId = stableId(item.sessionId) || stableId(item.session_id) || currentSessionId;
  const cwd = typeof item.cwd === 'string' && item.cwd.trim() ? item.cwd.trim() : currentCwd;
  const client = inferClient(path, item, sessionId, currentClient);
  const message = recordValue(item.message);
  const role = String(message.role || '').toLowerCase();

  if (item.type === 'user' && role === 'user') {
    if (hasContentType(message.content, 'tool_result')) {
      return {
        sessionId,
        turnId: currentTurnId,
        taskSummary: currentTaskSummary,
        client,
        answerSource: currentAnswerSource,
        cwd,
      };
    }
    const taskSummary = summarizeTask(contentText(message.content)) || currentTaskSummary;
    const turnId = stableId(item.uuid) || timestampKey(item.timestamp) || currentTurnId;
    return { sessionId, turnId, taskSummary, client, answerSource: '', cwd };
  }

  if (item.type !== 'assistant' || role !== 'assistant') {
    return {
      sessionId,
      turnId: currentTurnId,
      taskSummary: currentTaskSummary,
      client,
      answerSource: currentAnswerSource,
      cwd,
    };
  }
  const text = truncateTail(contentText(message.content).trim(), 24_000);
  const answerSource = text || currentAnswerSource;
  const stopReason = String(message.stop_reason || '').toLowerCase();
  const completionId = stableId(message.id) || timestampKey(item.timestamp);
  if (client !== 'qoder-cli' || stopReason !== 'end_turn' || !sessionId || !completionId || !answerSource) {
    return { sessionId, turnId: currentTurnId, taskSummary: currentTaskSummary, client, answerSource, cwd };
  }

  return {
    sessionId,
    turnId: currentTurnId,
    taskSummary: '',
    client,
    answerSource,
    cwd,
    event: completionEvent(client, sessionId, completionId, currentTaskSummary, 'qoder-session', cwd),
  };
};

export const parseQoderDesktopCompletionLine = (line: string, path: string): QoderDesktopCompletion | null => {
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}).*\[ACPProgressStateMachine\] State transition: [^,]+ -> completed, trigger: chat_finish:success:200, sessionId: ([^\s,]+)/.exec(line);
  if (!match?.[1] || !match[2]) return null;
  const normalized = normalizedPath(path);
  const questWindow = normalized.includes('/questwindow/');
  const desktopWindow = /\/window\d+\//.test(normalized);
  if (!questWindow && !desktopWindow) return null;
  const sessionId = match[2].trim();
  if (!questWindow && isQuestSession(sessionId)) return null;
  return {
    sessionId,
    completionId: match[1].replace(/\D/g, ''),
    client: questWindow ? 'qoder-quest' : 'qoder-desktop',
  };
};
