import { http } from './http'
import type { SessionCatalog, SessionMatch, SessionRule, SessionSourceInput } from '../types/session-source'

const route = '/api/session-sources'

export const sessionApi = {
  list: () => http.get<SessionCatalog>(route),
  pickDirectory: () => http.post<{ root: SessionCatalog['roots'][number] | null }>(route + '/pick-directory'),
  save: (source: SessionSourceInput) => http.put<SessionCatalog>(route, source),
  remove: (id: string, revision: number) =>
    http.delete<SessionCatalog>(`${route}/${encodeURIComponent(id)}?revision=${revision}`),
  preview: (rule: SessionRule, filename: string, sample: string, signal: AbortSignal) =>
    http.post<{ results: SessionMatch[] }>(route + '/preview', { rule, filename, sample }, signal),
}
