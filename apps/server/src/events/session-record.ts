import { recordValue } from '../utils/event-record';

export type SessionRecord = Record<string, unknown>;

export const sessionRecord = (line: string | SessionRecord): SessionRecord => {
  if (typeof line !== 'string') return line;
  try {
    return recordValue(JSON.parse(line));
  } catch {
    return {};
  }
};

export const stableId = (value: unknown): string => {
  if (typeof value === 'string') return value.trim();
  return Number.isSafeInteger(value) ? String(value) : '';
};
