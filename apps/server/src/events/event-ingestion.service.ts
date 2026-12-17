import { BadRequestException, Injectable, Logger, Optional, type MessageEvent, type OnModuleDestroy } from '@nestjs/common';
import { Subject, auditTime, share } from 'rxjs';
import { AppConfigService } from '../config/app-config.service';
import { DatabaseService } from '../database/database.service';
import type { NormalizedEvent } from '../database/database.types';
import { ExtensionsService, isCustomClient } from '../extensions/extensions.service';
import { PlatformScannerService } from '../extensions/platform-scanner.service';
import { UserSettingsService } from '../settings/user-settings.service';
import { isCodexInternalMessage, codexUserText } from './codex-message';
import { cleanAnswerText, isRecoverableFailure, parseHeartbeatResult } from '../utils/event-text';

const VERIFIED_SOURCES: Record<string, Set<string>> = {
  'codex-cli': new Set(['codex', 'codex-notify', 'codex-app-server', 'codex-session']),
  'codex-desktop': new Set(['codex-session']),
  'claude-cli': new Set(['claude']),
  'claude-desktop': new Set(['claude-desktop']),
  'qoder-cli': new Set(['qoder']),
  'qoder-desktop': new Set(['qoder']),
  'qoder-quest': new Set(['qoder']),
  'hermes-cli': new Set(['hermes']),
  'hermes-desktop': new Set(['hermes', 'hermes-desktop']),
  'cursor-cli': new Set(['cursor']),
  'cursor-desktop': new Set(['cursor']),
};

@Injectable()
export class EventIngestionService implements OnModuleDestroy {
  private readonly logger = new Logger(EventIngestionService.name);
  // A batch of terminal records only needs one dashboard refresh. Never stream
  // prompts, metadata or answers. The dashboard re-reads the committed rows.
  private readonly changed = new Subject<MessageEvent>();
  readonly changes = this.changed.pipe(auditTime(30), share());

  constructor(
    private readonly database: DatabaseService,
    private readonly config: AppConfigService,
    private readonly extensions: ExtensionsService,
    private readonly settings: UserSettingsService,
    @Optional() private readonly scanner?: PlatformScannerService,
  ) {}

  onModuleDestroy(): void {
    this.changed.complete();
  }

  ingest(event: NormalizedEvent, channels: string[], answerSource?: unknown): [number, boolean] {
    const extensionKey = this.extensions.resolve(event.client);
    if (extensionKey === 'other') {
      const migrated = this.extensions.legacyMigration(event.client);
      if (migrated) {
        throw new BadRequestException(`client key "${event.client}" was migrated to "${migrated}"; send the canonical key`);
      }
      throw new BadRequestException('event client must be a canonical extension key');
    }
    const custom = isCustomClient(extensionKey);
    if (custom !== (event.source === 'custom-session')
      || (custom && (event.client !== extensionKey || !this.extensions.get(extensionKey).adapter.active))) {
      throw new BadRequestException('invalid or inactive custom session source');
    }
    // HTTP producers can carry the same injected control records as JSONL.
    // Keep those diagnostics local and strip any wrapper around a real task.
    if (extensionKey.startsWith('codex-') && event.source !== 'dashboard') {
      const question = event.metadata.task_summary || event.message;
      if (isCodexInternalMessage(question)) {
        event.metadata.notification_state = 'diagnostic';
        event.metadata.terminal = false;
      } else if (typeof question === 'string') {
        const cleaned = codexUserText(question);
        if (cleaned && cleaned !== question.trim()) {
          event.metadata.task_summary = cleaned;
          if (event.message.includes(question)) event.message = event.message.replace(question, cleaned);
        }
      }
    }
    const metadataSource = event.metadata.answer_source;
    delete event.metadata.answer_source;
    delete event.metadata.answer_text;
    const source = typeof answerSource === 'string'
      ? answerSource
      : typeof metadataSource === 'string' ? metadataSource : '';
    const heartbeat = event.status === 'completed'
      && event.client === 'codex-desktop'
      && event.source.trim().toLowerCase() === 'codex-session'
      ? parseHeartbeatResult(source)
      : null;
    if (heartbeat) {
      const message = cleanAnswerText(heartbeat.message);
      event.title = heartbeat.decision === 'NOTIFY'
        ? `${heartbeat.automationId} 有新进展`
        : `${heartbeat.automationId} 状态检查`;
      event.message = message;
      event.metadata.task_summary = heartbeat.automationId;
      event.metadata.automation_id = heartbeat.automationId;
      event.metadata.automation_decision = heartbeat.decision;
      event.metadata.answer_text = message;
      if (heartbeat.decision === 'DONT_NOTIFY') {
        event.metadata.notification_state = 'diagnostic';
        event.metadata.terminal = false;
      }
    } else if (event.status === 'completed' && source) {
      event.metadata.answer_text = cleanAnswerText(source);
    }
    const failureText = [
      event.message,
      event.error_code || '',
      typeof event.metadata.failure_message === 'string' ? event.metadata.failure_message : '',
    ].join(' ');
    const explicitlyDiagnostic = event.metadata.notification_state === 'diagnostic'
      || event.metadata.terminal === false
      || event.status === 'tool_failed';
    const recoverableFailure = event.status === 'failed' && !explicitlyDiagnostic && isRecoverableFailure(failureText);
    if (explicitlyDiagnostic) event.metadata.notification_state = 'diagnostic';
    else if (recoverableFailure) event.metadata.notification_state = 'provisional';

    const verified = custom || Boolean(VERIFIED_SOURCES[extensionKey]?.has(event.source.trim().toLowerCase()));
    const deliveryChannels = explicitlyDiagnostic ? [] : this.deliveryChannelsFor(event.client, channels, verified);
    const deliveryDelay = event.status === 'completed'
      ? this.config.answerCaptureGraceMs
      : recoverableFailure ? Number(this.config.recoverableFailureGraceMs || 0) : 0;
    const [eventId, inserted] = this.database.insertEvent(event, deliveryChannels, deliveryDelay);
    if (inserted) this.changed.next({ data: 'refresh' });
    const sessionId = typeof event.metadata.session_id === 'string'
      ? event.metadata.session_id
      : typeof event.metadata.thread_id === 'string' ? event.metadata.thread_id : '';
    if (!custom && sessionId && ['completed', 'interrupted'].includes(event.status)) {
      this.suppressProvisionalFailures(event.client, sessionId);
    }
    if (inserted && verified) {
      try {
        this.settings.markMonitorVerified(extensionKey, event.source);
      } catch (error) {
        this.logger.warn(`Unable to persist monitor verification: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return [eventId, inserted];
  }

  deliveryChannelsFor(client: string, channels: string[], verified = false): string[] {
    if (!channels.length) return [];
    if (isCustomClient(client)) {
      if (!this.extensions.customNotificationsEnabled(client)) return [];
    } else if (!this.scanner) return [...channels];
    const settings = this.settings.snapshot();
    // A verified event establishes this source before markMonitorVerified
    // persists it. A missed install probe must not mute its first new result.
    if (verified && !settings.hasVisiblePreference) return [...channels];
    const visible = this.extensions.effectiveVisibleKeys(this.scanner?.snapshot(), settings);
    return visible.includes(client) ? [...channels] : [];
  }

  /** Called by watchers when a user starts a follow-up turn. */
  suppressProvisionalFailures(client: string, sessionId: string): void {
    try {
      this.database.suppressProvisionalFailures(this.extensions.resolve(client), sessionId);
    } catch (error) {
      this.logger.warn(`Unable to suppress provisional failures: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
