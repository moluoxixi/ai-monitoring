export interface CodexTask {
  turn_id: string
  status: 'completed' | 'failed' | 'interrupted' | 'running'
  task_summary: string
  created_at: string
  event_id: number | null
  answer_text: string
  failure_message: string
  error_code: string | null
}

export interface CodexSession {
  thread_id: string
  client: 'codex-cli' | 'codex-desktop'
  task_count: number
  updated_at: string
  task_summary: string
  latest_status: CodexTask['status'] | null
}

interface HistoryPage<T> {
  items: T[]
  total: number
  offset: number
  limit: number
  has_more: boolean
}

export interface CodexSessionsPage extends HistoryPage<CodexSession> {
  diagnostic: string
  indexing: boolean
}

export interface CodexTasksPage extends HistoryPage<CodexTask> {
  session: CodexSession
}
