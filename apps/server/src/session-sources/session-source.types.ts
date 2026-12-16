export type BuiltinPreset = 'codex' | 'claude-desktop' | 'qoder-cli';

export interface SessionRule {
  version: 1;
  preset: BuiltinPreset | 'custom';
  name: string;
  root: string;
  pattern: string;
  format: 'jsonl' | 'json';
  completion: { field: string; equals: string | boolean | number };
  where?: { field: string; equals: string }[];
  records?: string;
  fields?: { sessionId: string; turnId: string; answer?: string };
}

export interface SourceStatus {
  files?: number;
  lastReadAt?: string;
  lastMatchAt?: string;
  diagnostic?: string;
}

export interface SessionSource extends SourceStatus {
  id: string;
  rule: SessionRule;
  enabled: boolean;
  notify: boolean;
  rootId: string;
  revision: number;
  /** UTC milliseconds. Changing only the display name or delivery preference keeps the baseline. */
  baselineAt?: number;
}

export interface SessionRoot {
  id: string;
  path: string;
  preset?: BuiltinPreset;
}
