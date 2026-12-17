import { ConflictException, Injectable, NotFoundException, Optional, type OnModuleDestroy } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { DatabaseService } from '../database/database.service';
import { codexUserText, isCodexInternalMessage } from '../events/codex-message';
import { codexTerminalKeys } from '../events/codex-terminal-identity';
import { SessionSourcesService } from '../session-sources/session-sources.service';
import type { SessionSource } from '../session-sources/session-source.types';
import { cleanAnswerText, sanitizeFailureMessage, summarizeTask } from '../utils/event-text';
import { readAnswers, type IndexedFile, type IndexedTask } from './codex-history-file';
import { CodexHistoryIndex, type SessionSummary, type TaskEntry } from './codex-history-index';

export interface PageRequest {
  offset: number;
  limit: number;
}

function paginate<T>(rows: T[], { offset, limit }: PageRequest) {
  return {
    items: rows.slice(offset, offset + limit), total: rows.length,
    offset, limit, has_more: rows.length > offset + limit,
  };
}

function eventKeys({ file, task }: TaskEntry): string[] {
  const { sessionId, client } = file.parser;
  const { status, turn_id } = task;
  if (status === 'running') return [];
  return codexTerminalKeys({
    client, status, source: 'codex-session',
    kind: status === 'interrupted' ? 'turn_aborted' : 'task_complete',
    source_event_id: `${sessionId}:${turn_id}:${status}`,
    metadata: { thread_id: sessionId, turn_id },
  })?.keys ?? [];
}

@Injectable()
export class SessionsService implements OnModuleDestroy {
  private cached?: { source: SessionSource; index: CodexHistoryIndex };
  private readonly unsubscribe: () => void;

  constructor(
    private readonly sources: SessionSourcesService,
    private readonly database: DatabaseService,
    @Optional() private readonly config?: AppConfigService,
  ) {
    this.unsubscribe = sources.subscribe(() => {
      if (this.cached?.source !== sources.get('codex')) this.cached = undefined;
    });
  }

  onModuleDestroy(): void {
    this.cached = undefined;
    this.unsubscribe();
  }

  private authorizedIndex() {
    const source = this.sources.get('codex');
    // Pausing the live watcher does not revoke the directory grant. A disabled
    // entry restored after a mount disappeared, however, is not itself a grant.
    if (!source || source.rule.preset !== 'codex' || !this.sources.catalog().roots.some(root =>
      root.id === source.rootId && root.path === source.rule.root && (!root.preset || root.preset === 'codex'))) {
      this.cached = undefined;
      return;
    }
    if (this.cached?.source !== source) {
      const current = () => this.cached?.source === source && this.sources.get('codex') === source;
      // This extra read-only root is not a session source. It cannot inherit
      // live notifications, become a selectable grant, or follow custom roots.
      const archive = source.rootId === 'builtin-codex' && source.rule.root === this.config?.codexSessionsPath
        ? this.config.codexArchivedSessionsPath : undefined;
      this.cached = { source, index: new CodexHistoryIndex(source.rule, current, archive) };
    }
    return this.cached;
  }

  async list(page: PageRequest, q: string) {
    const authorized = this.authorizedIndex();
    if (!authorized) {
      return { ...paginate<SessionSummary>([], page), indexing: false, diagnostic: '请重新确认 Codex 会话目录授权' };
    }
    const { index } = authorized;
    const { threads, indexing } = await index.view();
    if (!index.current()) throw new ConflictException('会话来源已更改，请刷新');
    const search = q.trim().toLowerCase();
    const rows = threads.filter(({ summary, entries }) => !search || summary.thread_id.toLowerCase().includes(search)
      || summary.task_summary.toLowerCase().includes(search)
      || entries.some(({ task }) => task.task_summary.toLowerCase().includes(search)));
    return { ...paginate(rows.map(row => row.summary), page), indexing, diagnostic: index.diagnostic };
  }

  async detail(threadId: string, page: PageRequest) {
    const authorized = this.authorizedIndex();
    if (!authorized) throw new NotFoundException('未找到会话');
    const { index } = authorized;
    const { threads } = await index.view(threadId);
    const thread = threads[0];
    if (!thread || !index.current()) throw new NotFoundException('未找到会话');
    const result = paginate(thread.entries, page);
    const byFile = new Map<IndexedFile, IndexedTask[]>();
    for (const { file, task } of result.items) {
      const group = byFile.get(file) ?? [];
      group.push(task);
      byFile.set(file, group);
    }
    const answers = new Map<IndexedTask, string>();
    try {
      for (const [file, tasks] of byFile) {
        const rows = await readAnswers(file, tasks, index.current);
        for (const [task, answer] of rows) answers.set(task, answer);
      }
    } catch {
      throw new ConflictException('会话内容已更改，请刷新');
    }
    if (!index.current()) throw new ConflictException('会话来源已更改，请刷新');
    const keys = result.items.map(eventKeys);
    const events = new Map(this.database.eventsBySourceIds(keys.flat()).filter(event =>
      codexTerminalKeys(event) && !isCodexInternalMessage(event.metadata.task_summary))
      .map(event => [event.source_event_id, event]));
    const items = result.items.map(({ file, task }, i) => {
      const event = keys[i]!.map(key => events.get(key)).find(row => row?.client === file.parser.client);
      const stored = event?.answer_text;
      return {
        turn_id: task.turn_id,
        status: task.status,
        task_summary: task.task_summary || cleanAnswerText(summarizeTask(codexUserText(event?.metadata.task_summary))),
        created_at: task.created_at,
        event_id: event?.id ?? null,
        answer_text: answers.get(task) || (stored && !isCodexInternalMessage(stored) ? cleanAnswerText(stored) : ''),
        failure_message: task.failure_message || sanitizeFailureMessage(event?.metadata.failure_message),
        error_code: task.error_code,
      };
    });
    return { ...result, session: thread.summary, items };
  }
}
