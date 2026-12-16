export type BuiltinPreset = 'codex' | 'claude-desktop' | 'qoder-cli'
export type SessionFormat = 'json' | 'jsonl'
export type SessionTemplate = BuiltinPreset | SessionFormat

export interface SessionRule {
  version: 1
  preset: BuiltinPreset | 'custom'
  name: string
  root: string
  pattern: string
  format: SessionFormat
  completion: { field: string; equals: string | number | boolean }
  records?: string
  where?: { field: string; equals: string }[]
  fields?: { sessionId: string; turnId: string; answer?: string }
}

export interface SessionSourceInput {
  id?: string
  revision?: number
  rule: SessionRule
  rootId: string
  enabled: boolean
  notify: boolean
}

export interface SessionSource extends SessionSourceInput {
  id: string
  revision: number
  diagnostic?: string
  files?: number
  lastReadAt?: string
  lastMatchAt?: string
}

export interface SessionCatalog {
  sources: SessionSource[]
  canPickDirectory: boolean
  roots: { id: string; path: string; preset?: BuiltinPreset }[]
}

export interface SessionMatch {
  line: number
  hit?: string
  skip?: string
  other?: string
}
