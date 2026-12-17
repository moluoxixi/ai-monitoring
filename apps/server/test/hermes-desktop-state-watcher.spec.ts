import Database from 'better-sqlite3';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfigService } from '../src/config/app-config.service';
import {
  HermesDesktopStateWatcherService,
  hermesDesktopCompletedEvent,
  parseHermesDesktopRequestDump,
  parseHermesDesktopLogLine,
} from '../src/events/hermes-desktop-state-watcher.service';

describe('HermesDesktopStateWatcher', () => {
  it('keeps offline terminal rows quiet while an older unfinished assistant completes in place', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hermes-state-'));
    const config = {
      hermesStatePath: join(root, 'state.db'), hermesSessionsPath: join(root, 'sessions'),
      hermesDesktopLogPath: join(root, 'desktop.log'),
    } as AppConfigService;
    const db = new Database(config.hermesStatePath);
    const ingest = vi.fn();
    const createWatcher = () => new HermesDesktopStateWatcherService(config,
      { deliveryChannels: () => ['openclaw-qq'] } as never, { ingest } as never);
    let service = createWatcher();
    vi.useFakeTimers();
    try {
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, started_at INTEGER);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, active INTEGER,
          finish_reason TEXT, content TEXT);
        INSERT INTO sessions VALUES ('old', 'tui', 1), ('other', 'tui', 2);
        INSERT INTO messages VALUES
          (1, 'old', 'user', 1, NULL, '等待结果'),
          (2, 'old', 'assistant', 1, NULL, '草稿'),
          (3, 'other', 'assistant', 1, 'stop', '已完成');
      `);
      const interrupted = '[hermes] ⚡ Interrupted during API call.\n';
      writeFileSync(config.hermesDesktopLogPath, interrupted + '[hermes] ⚡ Inter');
      service.onModuleInit();
      vi.advanceTimersByTime(1000);
      expect(ingest).not.toHaveBeenCalled();
      db.exec("UPDATE messages SET finish_reason = 'stop', content = '完成' WHERE id = 2");
      appendFileSync(config.hermesDesktopLogPath, 'rupted during API call.\n');
      vi.advanceTimersByTime(2000);
      expect(ingest).toHaveBeenCalledTimes(2);
      expect(ingest).toHaveBeenCalledWith(expect.objectContaining({
        source_event_id: 'hermes-desktop:assistant:2', metadata: expect.objectContaining({ task_summary: '等待结果' }),
      }), ['openclaw-qq'], '完成');
      expect(ingest).toHaveBeenCalledWith(expect.objectContaining({
        source_event_id: `hermes-desktop:log-interrupted:${Buffer.byteLength(interrupted)}`,
      }), ['openclaw-qq']);
      await service.onModuleDestroy();

      db.exec("INSERT INTO messages VALUES (4, 'old', 'assistant', 1, 'stop', '停机完成')");
      appendFileSync(config.hermesDesktopLogPath, interrupted);
      service = createWatcher();
      service.onModuleInit();
      db.exec("INSERT INTO messages VALUES (5, 'old', 'assistant', 1, 'stop', '新回复')");
      vi.advanceTimersByTime(2000);
      expect(ingest).toHaveBeenCalledTimes(3);
      expect(ingest).toHaveBeenLastCalledWith(expect.objectContaining({
        source_event_id: 'hermes-desktop:assistant:5',
      }), ['openclaw-qq'], '新回复');
    } finally {
      vi.useRealTimers();
      await service.onModuleDestroy();
      db.close();
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('maps a terminal TUI assistant row to one completed event', () => {
    const event = hermesDesktopCompletedEvent({
      id: 42,
      session_id: 'session',
      content: '任务已完成',
      task_summary: '检查监控',
    });

    expect(event).toMatchObject({
      source_event_id: 'hermes-desktop:assistant:42',
      source: 'hermes-desktop',
      client: 'hermes-desktop',
      status: 'completed',
      metadata: {
        session_id: 'session',
        task_summary: '检查监控',
        answer_source: '任务已完成',
      },
    });
  });

  it('maps documented failure and interruption finish reasons without retaining partial answers', () => {
    expect(hermesDesktopCompletedEvent({
      id: 43,
      session_id: 'session',
      content: 'partial failure response',
      task_summary: '失败任务',
      finish_reason: 'error',
    })).toMatchObject({
      status: 'failed',
      kind: 'assistant_failed',
      error_code: 'hermes_desktop_error',
      metadata: { task_summary: '失败任务' },
    });

    expect(hermesDesktopCompletedEvent({
      id: 44,
      session_id: 'session',
      content: 'partial interrupted response',
      task_summary: '中断任务',
      finish_reason: 'cancelled',
    })).toMatchObject({
      status: 'interrupted',
      kind: 'assistant_interrupted',
      metadata: { task_summary: '中断任务' },
    });
  });

  it('maps a desktop interruption log line without retaining log text', () => {
    const event = parseHermesDesktopLogLine(
      '[hermes] ⚡ Interrupted during API call.',
      'hermes-desktop:log-interrupted:128',
      'session',
      '检查监控',
    );

    expect(event).toMatchObject({
      source_event_id: 'hermes-desktop:log-interrupted:128',
      status: 'interrupted',
      kind: 'assistant_interrupted',
      metadata: {
        session_id: 'session',
        task_summary: '检查监控',
        detection_source: 'desktop_log',
      },
    });
    expect(parseHermesDesktopLogLine('[hermes] normal line', 'event')).toBeNull();
    expect(parseHermesDesktopLogLine('[hermes] message mentions interrupted during API call.', 'event')).toBeNull();
    expect(parseHermesDesktopLogLine('[hermes] [subagent-0] ⚡ Interrupted during API call.', 'event')).toBeNull();
  });

  it('maps a request dump error without retaining request headers or body', () => {
    const event = parseHermesDesktopRequestDump(JSON.stringify({
      session_id: 'session',
      reason: 'non_retryable_client_error',
      request: {
        headers: { Authorization: 'Bearer private-token' },
        body: { messages: [{ content: 'private conversation' }] },
      },
      error: {
        type: 'AuthenticationError',
        status_code: 401,
        message: 'Authorization: Bearer private-token invalid token',
        response_text: 'private upstream response',
      },
    }), 'hermes-desktop:request-dump:1', '验证桌面端');

    expect(event).toMatchObject({
      source_event_id: 'hermes-desktop:request-dump:1',
      source: 'hermes-desktop',
      client: 'hermes-desktop',
      status: 'tool_failed',
      error_code: 'AuthenticationError',
      metadata: { task_summary: '验证桌面端' },
    });
    expect(JSON.stringify(event)).not.toContain('private-token');
    expect(JSON.stringify(event)).not.toContain('private conversation');
    expect(JSON.stringify(event)).not.toContain('private upstream response');
  });

  it('ignores malformed request dumps and empty assistant rows', () => {
    expect(parseHermesDesktopRequestDump('{', 'event')).toBeNull();
    expect(hermesDesktopCompletedEvent({
      id: 1,
      session_id: 'session',
      content: '',
      task_summary: 'question',
    })).toBeNull();
  });
});
