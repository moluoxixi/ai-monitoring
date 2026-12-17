import type { CodexSessionsPage, CodexTasksPage } from '../types/codex-history'
import { http } from './http'

const base = '/api/sessions/codex'

export const codexHistoryApi = {
  sessions: (query: string, offset: number, limit: number, signal: AbortSignal) =>
    http.get<CodexSessionsPage>(`${base}?limit=${limit}&offset=${offset}&q=${encodeURIComponent(query)}`, signal),
  tasks: (threadId: string, offset: number, limit: number, signal: AbortSignal) =>
    http.get<CodexTasksPage>(`${base}/${encodeURIComponent(threadId)}?limit=${limit}&offset=${offset}`, signal),
}
