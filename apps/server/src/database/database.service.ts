import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Database from 'better-sqlite3';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { AppConfigService } from '../config/app-config.service';
import { isSupportedChannel, OPENCLAW_QQ, SUPPORTED_CHANNEL_IDS } from '../channels/supported-channels';
import { codexTerminalKeys } from '../events/codex-terminal-identity';
import { ExtensionsService } from '../extensions/extensions.service';
import type {
  DeliveryRow,
  EventRow,
  InboundReplyRow,
  InboundReplyState,
  NormalizedEvent,
  ReplyRoute,
} from './database.types';
import { MAX_ANSWER_TEXT_LENGTH, truncateTail } from '../utils/event-text';

export const utcNow = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');

type StoredEvent = Pick<EventRow, 'id' | 'source_event_id' | 'source' | 'client' | 'kind' | 'status' | 'message'>
  & { metadata_json: string; answer_text: string | null };

export interface SessionFileCursor {
  signature: string;
  identity: string;
  offset: number;
  baseline: number;
  digest: string;
  size: number;
  mtime: number;
}

const parseMetadata = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
};

const replyContinuationId = (client: string, metadata: Record<string, unknown>): string | null => {
  const value = ['codex-cli', 'codex-desktop'].includes(client)
    ? metadata.thread_id
    : ['claude-cli', 'claude-desktop', 'qoder-cli'].includes(client)
      ? metadata.session_id
      : null;
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized && normalized !== 'unknown-session' ? normalized : null;
};

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly db: Database.Database;
  // Take the boundary before any producers start. Never use second-resolution
  // timestamps or file mtimes to decide whether an old queue row may be sent.
  private readonly priorDeliveryId: number;
  private readonly priorEventId: number;

  constructor(
    config: AppConfigService,
    private readonly extensions: ExtensionsService,
  ) {
    mkdirSync(dirname(config.dbPath), { recursive: true });
    this.db = new Database(config.dbPath, { timeout: 30_000 });
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.function('ai_client_key', (value: unknown) => this.extensions.resolve(typeof value === 'string' ? value : null));
    this.initialize();
    this.priorDeliveryId = this.db.prepare('SELECT COALESCE(MAX(id), 0) FROM deliveries').pluck().get() as number;
    this.priorEventId = this.db.prepare('SELECT COALESCE(MAX(id), 0) FROM events').pluck().get() as number;
    this.backfillQoderCliReplyRoutes(config.replyRouteTtlMs);
  }

  onModuleDestroy(): void {
    this.db.close();
  }

  sessionFileCursor(client: string, file: string): SessionFileCursor | undefined {
    return this.db.prepare(`
      SELECT signature, identity, offset, baseline, digest, size, mtime
      FROM session_file_cursors WHERE client = ? AND file = ?
    `).get(client, file) as SessionFileCursor | undefined;
  }

  /** Baselines, event inserts, outbox rows and cursor advancement share one transaction.
   * Only fingerprints are retained for historical turns. No sample text is stored. */
  commitSessionFile(
    client: string, file: string, cursor: SessionFileCursor,
    matches: Array<{ key: string; history: boolean; hasAnswer: boolean }>,
    ingest: (index: number, enrichOnly: boolean) => void,
  ): void {
    this.db.transaction(() => {
      if (matches.length) {
        const remember = this.db.prepare(`
          INSERT OR IGNORE INTO session_file_terminals (client, key, needs_answer) VALUES (?, ?, ?)
        `);
        const enrich = this.db.prepare(`
          UPDATE session_file_terminals SET needs_answer = 0 WHERE client = ? AND key = ? AND needs_answer = 1
        `);
        matches.forEach(({ key, history, hasAnswer }, index) => {
          const fresh = remember.run(client, key, !history && !hasAnswer ? 1 : 0).changes > 0;
          if (history) return;
          if (fresh || (hasAnswer && enrich.run(client, key).changes > 0)) ingest(index, !fresh);
        });
      }
      this.db.prepare(`
        INSERT OR REPLACE INTO session_file_cursors
          (client, file, signature, identity, offset, baseline, digest, size, mtime)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(client, file, cursor.signature, cursor.identity, cursor.offset, cursor.baseline, cursor.digest, cursor.size, cursor.mtime);
    })();
  }

  insertEvent(event: NormalizedEvent, channels: string[], deliveryDelayMs = 0): [number, boolean, number] {
    return this.db.transaction((): [number, boolean, number] => {
      const aliases = codexTerminalKeys(event);
      const keys = aliases?.keys ?? [event.source_event_id];
      const candidates = this.db.prepare(`
        SELECT id, source_event_id, source, client, kind, status, message, metadata_json, answer_text
        FROM events WHERE source_event_id IN (${keys.map(() => '?').join(',')})
      `).all(...keys) as StoredEvent[];
      const sourceEventId = aliases && event.source === 'codex-session'
        && candidates.some(row => row.source_event_id === event.source_event_id && row.client !== event.client)
        ? aliases.fallback : event.source_event_id;
      const existing = candidates.find(row => row.source_event_id === sourceEventId)
        ?? (aliases && candidates.find(row => row.client === event.client
          && codexTerminalKeys({ ...row, metadata: parseMetadata(row.metadata_json) })));
      if (existing) {
        // HTTP-only events keep their scoped key until the file confirms
        // ownership. Preserve row IDs, replies and pending/sent deliveries.
        if (aliases && event.source === 'codex-session' && existing.source_event_id !== sourceEventId) {
          this.db.prepare('UPDATE events SET source_event_id = ?, source = ?, kind = ? WHERE id = ?')
            .run(sourceEventId, event.source, event.kind, existing.id);
        }
        const currentMetadata = parseMetadata(existing.metadata_json);
        const additions = ['task_summary', 'failure_message'].reduce<Record<string, unknown>>((result, key) => {
          const value = event.metadata[key];
          if (typeof value === 'string' && value && typeof currentMetadata[key] !== 'string') result[key] = value;
          return result;
        }, {});
        if (aliases && event.source === 'codex-session' && event.metadata.timing && !currentMetadata.timing) {
          additions.timing = event.metadata.timing;
        }
        const answerText = event.status === 'completed' && typeof event.metadata.answer_text === 'string'
          ? truncateTail(event.metadata.answer_text, MAX_ANSWER_TEXT_LENGTH)
          : '';
        const shouldAddAnswer = Boolean(answerText) && !existing.answer_text;
        if (Object.keys(additions).length || shouldAddAnswer) {
          const message = additions.task_summary ? event.message : undefined;
          this.db.prepare(`
            UPDATE events
            SET message = ?, metadata_json = ?,
                answer_text = CASE WHEN answer_text IS NULL OR answer_text = '' THEN ? ELSE answer_text END
            WHERE id = ?
          `).run(
            message ?? existing.message,
            JSON.stringify({ ...currentMetadata, ...additions }),
            shouldAddAnswer ? answerText : null,
            existing.id,
          );
        }
        // All producers may enrich a prior event. A new recipient never
        // inherits a delivery for a result that already exists.
        return [existing.id, false, 0];
      }

      const createdAt = utcNow();
      const result = this.db.prepare(`
        INSERT INTO events
          (source_event_id, source, client, kind, status, title, message, error_code, metadata_json, answer_text, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        sourceEventId,
        event.source,
        event.client,
        event.kind,
        event.status,
        event.title,
        event.message,
        event.error_code,
        JSON.stringify(Object.fromEntries(Object.entries(event.metadata).filter(([key]) => !['answer_source', 'answer_text'].includes(key)))),
        event.status === 'completed' && typeof event.metadata.answer_text === 'string'
          ? truncateTail(event.metadata.answer_text, MAX_ANSWER_TEXT_LENGTH)
          : null,
        createdAt,
      );
      const eventId = Number(result.lastInsertRowid);
      const delivery = this.db.prepare(
        'INSERT OR IGNORE INTO deliveries (event_id, channel, next_attempt_at) VALUES (?, ?, ?)',
      );
      const deliveryAt = new Date(Date.now() + Math.max(0, deliveryDelayMs)).toISOString().replace(/\.\d{3}Z$/, '+00:00');
      let deliveriesAdded = 0;
      for (const channel of channels) {
        if (isSupportedChannel(channel)) deliveriesAdded += delivery.run(eventId, channel, deliveryAt).changes;
      }
      return [eventId, true, deliveriesAdded];
    })();
  }

  hasDeliveriesForEvent(eventId: number): boolean {
    const row = this.db.prepare('SELECT 1 AS found FROM deliveries WHERE event_id = ? LIMIT 1').get(eventId) as
      { found: number } | undefined;
    return row?.found === 1;
  }

  releaseDeliveries(eventId: number): void {
    if (eventId <= this.priorEventId) return;
    this.db.prepare(`
      UPDATE deliveries SET next_attempt_at = ? WHERE event_id = ? AND state = 'pending'
    `).run(utcNow(), eventId);
  }

  listEvents(limit = 100, client?: string): EventRow[] {
    const safeLimit = this.limit(limit);
    let rows: Record<string, unknown>[];
    if (client) {
      const resolved = this.extensions.resolve(client);
      const exact = resolved === 'other' && client.trim().toLowerCase() !== 'other';
      const predicate = exact ? 'lower(client) = lower(?)' : 'ai_client_key(client) = ?';
      rows = this.db.prepare(`SELECT * FROM events WHERE ${predicate} ORDER BY id DESC LIMIT ?`)
        .all(exact ? client : resolved, safeLimit) as Record<string, unknown>[];
    } else {
      rows = this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(safeLimit) as Record<string, unknown>[];
    }
    return rows.map((row) => this.eventRow(row));
  }

  getEvent(id: number, includeAnswerText = false): EventRow | null {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.eventRow(row, includeAnswerText) : null;
  }

  getEventBySourceEventId(sourceEventId: string): EventRow | null {
    const row = this.db.prepare('SELECT * FROM events WHERE source_event_id = ?').get(sourceEventId) as Record<string, unknown> | undefined;
    return row ? this.eventRow(row) : null;
  }

  /** Resolve a single history page through the unique producer index, without scanning the event log. */
  eventsBySourceIds(ids: string[]): EventRow[] {
    if (!ids.length) return [];
    const rows = this.db.prepare(`SELECT * FROM events WHERE source_event_id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids) as Record<string, unknown>[];
    return rows.map(row => this.eventRow(row, true));
  }

  /**
   * Cancel notification attempts for a recoverable failure when the same
   * client/session starts a follow-up turn. The event remains in history for
   * diagnostics, but it can no longer produce a stale failure notification.
   */
  suppressProvisionalFailures(client: string, sessionId: string): number {
    const normalizedSessionId = sessionId.trim();
    if (!normalizedSessionId) return 0;
    return this.db.transaction(() => {
      const rows = this.db.prepare(`
        SELECT e.id, e.metadata_json
        FROM events e
        WHERE e.id > ? AND e.client = ?
          AND e.status = 'failed'
          AND json_extract(e.metadata_json, '$.notification_state') = 'provisional'
          AND (
            json_extract(e.metadata_json, '$.session_id') = ?
            OR json_extract(e.metadata_json, '$.thread_id') = ?
          )
      `).all(this.priorEventId, client, normalizedSessionId, normalizedSessionId) as Array<{ id: number; metadata_json: string }>;
      if (!rows.length) return 0;
      const markDeliveries = this.db.prepare(`
        UPDATE deliveries
        SET state = 'dead', last_error = ?, lease_token = NULL, lease_expires_at = NULL
        WHERE event_id = ? AND state IN ('pending', 'retrying', 'claimed')
      `);
      const markEvent = this.db.prepare('UPDATE events SET metadata_json = ? WHERE id = ?');
      let changed = 0;
      for (const row of rows) {
        const current = parseMetadata(row.metadata_json);
        markDeliveries.run('superseded by a follow-up turn', row.id);
        markEvent.run(JSON.stringify({ ...current, notification_state: 'suppressed' }), row.id);
        changed += 1;
      }
      return changed;
    })();
  }

  /**
   * Re-check a delivery immediately before an external send. A follow-up turn
   * can suppress a claimed delivery after the worker has loaded its row; the
   * lease token makes that state transition observable without allowing a
   * stale worker to mark the row sent afterwards.
   */
  isClaimedDeliveryActive(id: number, leaseToken: string): boolean {
    if (id <= this.priorDeliveryId) return false;
    const row = this.db.prepare(`
      SELECT 1 AS active
      FROM deliveries
      WHERE id = ? AND state = 'claimed' AND lease_token = ?
    `).get(id, leaseToken) as { active: number } | undefined;
    return row?.active === 1;
  }

  countEventsByClient(): Map<string, number> {
    const rows = this.db.prepare('SELECT client, COUNT(*) AS count FROM events GROUP BY client')
      .all() as Array<{ client: string; count: number }>;
    const counts = new Map<string, number>();
    for (const row of rows) {
      const key = this.extensions.resolve(row.client);
      counts.set(key, (counts.get(key) ?? 0) + row.count);
    }
    return counts;
  }

  // A queued notification belongs to the previous recipient. Revoke outstanding
  // leases as well, so a late completion cannot requeue it for a new account.
  cancelPendingChannelDeliveries(channel: string): number {
    return this.db.prepare(`
      UPDATE deliveries
      SET state = 'archived', last_error = '通道已解绑或更换账号，已停止自动投递',
          lease_token = NULL, lease_expires_at = NULL
      WHERE channel = ? AND id > ? AND state IN ('pending', 'retrying', 'claimed', 'dead')
    `).run(channel, this.priorDeliveryId).changes;
  }

  listDeliveries(limit = 100, client?: string): DeliveryRow[] {
    const safeLimit = this.limit(limit);
    let query = `
      SELECT d.*, e.source, e.client, e.kind, e.status, e.title, e.message, e.error_code, e.metadata_json
      FROM deliveries d JOIN events e ON e.id = d.event_id`;
    const params: Array<string | number> = [];
    if (client) {
      const resolved = this.extensions.resolve(client);
      const exact = resolved === 'other' && client.trim().toLowerCase() !== 'other';
      query += exact ? ' WHERE lower(e.client) = lower(?)' : ' WHERE ai_client_key(e.client) = ?';
      params.push(exact ? client : resolved);
    }
    query += ' ORDER BY d.id DESC LIMIT ?';
    params.push(safeLimit);
    const rows = this.db.prepare(query).all(...params) as Record<string, unknown>[];
    return rows.map((row) => this.deliveryRow(row));
  }

  getDeliveriesForEvent(eventId: number): DeliveryRow[] {
    const rows = this.db.prepare(`
      SELECT d.*, e.source, e.client, e.kind, e.status, e.title, e.message, e.error_code, e.metadata_json
      FROM deliveries d JOIN events e ON e.id = d.event_id
      WHERE d.event_id = ?
      ORDER BY d.id
    `).all(eventId) as Record<string, unknown>[];
    return rows.map((row) => this.deliveryRow(row));
  }

  stats(): Record<string, number> {
    const result: Record<string, number> = {
      events: 0,
      completed: 0,
      failed: 0,
      interrupted: 0,
      tool_failed: 0,
      unknown: 0,
      pending: 0,
      claimed: 0,
      retrying: 0,
      sent: 0,
      dead: 0,
      archived: 0,
      unconfirmed: 0,
    };
    const eventRows = this.db.prepare('SELECT status, COUNT(*) AS count FROM events GROUP BY status').all() as Array<{ status: string; count: number }>;
    for (const row of eventRows) {
      result[row.status] = row.count;
      result.events = (result.events ?? 0) + row.count;
    }
    const deliveryRows = this.db.prepare(`
      SELECT CASE WHEN id <= ? AND state IN ('pending','claimed','retrying') THEN 'archived' ELSE state END AS state,
             COUNT(*) AS count FROM deliveries GROUP BY 1
    `).all(this.priorDeliveryId) as Array<{ state: string; count: number }>;
    for (const row of deliveryRows) result[row.state] = row.count;
    return result;
  }

  hasDueQq(now: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM deliveries WHERE id > ? AND channel = ? AND
      ((state IN ('pending', 'retrying') AND next_attempt_at <= ?) OR (state = 'claimed' AND lease_expires_at <= ?))
      LIMIT 1
    `).get(this.priorDeliveryId, OPENCLAW_QQ, now, now));
  }

  claimDueDeliveries(now: string, limit = 20, leaseMs = 60_000, allowQq = true): DeliveryRow[] {
    return this.db.transaction(() => {
      const eligible = SUPPORTED_CHANNEL_IDS.filter((id) => allowQq || id !== OPENCLAW_QQ);
      const safeLimit = this.limit(limit);
      const token = randomUUID();
      const leaseExpiresAt = new Date(Date.parse(now) + Math.max(1_000, leaseMs))
        .toISOString().replace(/\.\d{3}Z$/, '+00:00');
      this.db.prepare(`
        UPDATE deliveries
        SET state = 'claimed', lease_token = ?, lease_expires_at = ?
        WHERE id IN (
          SELECT id FROM deliveries
          WHERE id > ? AND channel IN (${eligible.map(() => '?').join(',')})
            AND ((state IN ('pending', 'retrying') AND next_attempt_at <= ?)
             OR (state = 'claimed' AND lease_expires_at <= ?))
          ORDER BY id LIMIT ?
        )
        AND ((state IN ('pending', 'retrying') AND next_attempt_at <= ?)
          OR (state = 'claimed' AND lease_expires_at <= ?))
      `).run(token, leaseExpiresAt, this.priorDeliveryId, ...eligible, now, now, safeLimit, now, now);
      const rows = this.db.prepare(`
        SELECT d.*, e.source, e.client, e.kind, e.status, e.title, e.message, e.error_code,
               e.metadata_json, e.answer_text, e.created_at AS event_created_at
        FROM deliveries d JOIN events e ON e.id = d.event_id
        WHERE d.state = 'claimed' AND d.lease_token = ?
        ORDER BY d.id
      `).all(token) as Record<string, unknown>[];
      return rows.map((row) => this.deliveryRow(row, true));
    })();
  }

  renewClaimedDelivery(id: number, leaseToken: string, now: string, leaseMs = 60_000): boolean {
    if (id <= this.priorDeliveryId) return false;
    const leaseExpiresAt = new Date(Date.parse(now) + Math.max(1_000, leaseMs))
      .toISOString().replace(/\.\d{3}Z$/, '+00:00');
    const result = this.db.prepare(`
      UPDATE deliveries SET lease_expires_at = ?
      WHERE id = ? AND state = 'claimed' AND lease_token = ?
    `).run(leaseExpiresAt, id, leaseToken);
    return result.changes > 0;
  }

  markClaimedDelivery(
    id: number,
    leaseToken: string,
    update: { state: string; attempts: number; nextAttemptAt: string; lastError?: string | null; sentAt?: string | null },
  ): boolean {
    if (id <= this.priorDeliveryId) return false;
    const result = this.db.prepare(`
      UPDATE deliveries
      SET state = ?, attempts = ?, next_attempt_at = ?, last_error = ?, sent_at = ?,
          lease_token = NULL, lease_expires_at = NULL
      WHERE id = ? AND state = 'claimed' AND lease_token = ?
    `).run(
      update.state,
      update.attempts,
      update.nextAttemptAt,
      update.lastError ?? null,
      update.sentAt ?? null,
      id,
      leaseToken,
    );
    return result.changes > 0;
  }

  retryDelivery(id: number): boolean {
    const result = this.db.prepare(`
      UPDATE deliveries SET state = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL, sent_at = NULL,
        lease_token = NULL, lease_expires_at = NULL
      WHERE id = ? AND id > ? AND state IN ('dead','retrying')
        AND channel IN (${SUPPORTED_CHANNEL_IDS.map(() => '?').join(',')})
        AND COALESCE(last_error, '') != 'superseded by a follow-up turn'
    `).run(utcNow(), id, this.priorDeliveryId, ...SUPPORTED_CHANNEL_IDS);
    return result.changes > 0;
  }

  ensureDeliveryReplyRoute(deliveryId: number, ttlMs: number): string | null {
    return this.db.transaction(() => {
      const row = this.db.prepare(`
        SELECT d.channel, d.reply_token, e.client, e.status, e.metadata_json
        FROM deliveries d JOIN events e ON e.id = d.event_id
        WHERE d.id = ?
      `).get(deliveryId) as {
        channel: string;
        reply_token: string | null;
        client: string;
        status: string;
        metadata_json: string;
      } | undefined;
      if (
        !row
        || row.channel !== 'openclaw-qq'
        || row.status !== 'completed'
      ) return null;
      if (!replyContinuationId(row.client, parseMetadata(row.metadata_json))) return null;
      if (row.reply_token) return row.reply_token;

      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + Math.max(60_000, ttlMs))
        .toISOString().replace(/\.\d{3}Z$/, '+00:00');
      const result = this.db.prepare(`
        UPDATE deliveries SET reply_token = ?, reply_expires_at = ?
        WHERE id = ? AND reply_token IS NULL
      `).run(token, expiresAt, deliveryId);
      if (result.changes > 0) return token;
      const existing = this.db.prepare('SELECT reply_token FROM deliveries WHERE id = ?').get(deliveryId) as
        { reply_token: string | null } | undefined;
      return existing?.reply_token || null;
    })();
  }

  resolveReplyRoute(token: string): ReplyRoute | null {
    const row = this.db.prepare(`
      SELECT d.id AS delivery_id, d.event_id, d.channel, d.state AS delivery_state,
             d.reply_token, d.reply_expires_at, d.reply_thread_id, e.client, e.metadata_json
      FROM deliveries d JOIN events e ON e.id = d.event_id
      WHERE d.reply_token = ?
    `).get(token) as Record<string, unknown> | undefined;
    if (!row) return null;
    const { metadata_json, ...rest } = row;
    return { ...rest, metadata: parseMetadata(metadata_json) } as unknown as ReplyRoute;
  }

  resolveReplyRouteForEvent(eventId: number): ReplyRoute | null {
    const row = this.db.prepare(`
      SELECT d.id AS delivery_id, d.event_id, d.channel, d.state AS delivery_state,
             d.reply_token, d.reply_expires_at, d.reply_thread_id, e.client, e.metadata_json
      FROM deliveries d JOIN events e ON e.id = d.event_id
      WHERE d.event_id = ? AND d.channel = 'openclaw-qq'
        AND d.reply_token IS NOT NULL AND d.reply_expires_at IS NOT NULL
        AND e.status = 'completed'
    `).get(eventId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const { metadata_json, ...rest } = row;
    const metadata = parseMetadata(metadata_json);
    if (!replyContinuationId(String(row.client || ''), metadata)) return null;
    return { ...rest, metadata } as unknown as ReplyRoute;
  }

  advanceReplyThreadId(deliveryId: number, expectedThreadId: string | null, nextThreadId: string): string | null {
    const normalizedNext = nextThreadId.trim();
    if (!normalizedNext) return null;
    const normalizedExpected = expectedThreadId?.trim() || null;
    const result = normalizedExpected === null
      ? this.db.prepare(`
        UPDATE deliveries SET reply_thread_id = ?
        WHERE id = ? AND reply_thread_id IS NULL
      `).run(normalizedNext, deliveryId)
      : this.db.prepare(`
        UPDATE deliveries SET reply_thread_id = ?
        WHERE id = ? AND reply_thread_id = ?
      `).run(normalizedNext, deliveryId, normalizedExpected);
    if (result.changes > 0) return normalizedNext;
    const existing = this.db.prepare('SELECT reply_thread_id FROM deliveries WHERE id = ?').get(deliveryId) as
      { reply_thread_id: string | null } | undefined;
    return existing?.reply_thread_id?.trim() || null;
  }

  claimInboundReply(input: {
    channel: string;
    externalMessageId: string;
    deliveryId: number;
    senderId: string;
    accountId: string;
    text: string;
  }): { inserted: boolean; reply: InboundReplyRow } {
    return this.db.transaction(() => {
      const result = this.db.prepare(`
        INSERT OR IGNORE INTO inbound_replies
          (channel, external_message_id, delivery_id, sender_id, account_id, text, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'processing', ?)
      `).run(
        input.channel,
        input.externalMessageId,
        input.deliveryId,
        input.senderId,
        input.accountId,
        input.text,
        utcNow(),
      );
      const row = this.db.prepare(`
        SELECT * FROM inbound_replies WHERE channel = ? AND external_message_id = ?
      `).get(input.channel, input.externalMessageId) as InboundReplyRow | undefined;
      if (!row) throw new Error('inbound reply idempotency record was not persisted');
      return { inserted: result.changes > 0, reply: row };
    })();
  }

  markInboundReply(id: number, state: Exclude<InboundReplyState, 'processing'>, lastError?: string): void {
    this.db.prepare(`
      UPDATE inbound_replies
      SET state = ?, last_error = ?, accepted_at = CASE WHEN ? = 'accepted' THEN ? ELSE NULL END
      WHERE id = ? AND state = 'processing'
    `).run(state, lastError?.slice(0, 2_000) || null, state, utcNow(), id);
  }

  private initialize(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_event_id TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL,
        client TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        error_code TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        answer_text TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_client ON events(client);
      CREATE INDEX IF NOT EXISTS idx_events_status ON events(status);
      CREATE TABLE IF NOT EXISTS session_source_baselines (
        client TEXT PRIMARY KEY, signature TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS session_file_cursors (
        client TEXT NOT NULL, file TEXT NOT NULL, signature TEXT NOT NULL, identity TEXT NOT NULL,
        offset INTEGER NOT NULL, baseline INTEGER NOT NULL, digest TEXT NOT NULL,
        size INTEGER NOT NULL, mtime REAL NOT NULL, PRIMARY KEY(client, file)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS session_file_terminals (
        client TEXT NOT NULL, key TEXT NOT NULL, needs_answer INTEGER NOT NULL,
        PRIMARY KEY(client, key)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        last_error TEXT,
        sent_at TEXT,
        lease_token TEXT,
        lease_expires_at TEXT,
        reply_token TEXT,
        reply_expires_at TEXT,
        reply_thread_id TEXT,
        UNIQUE(event_id, channel)
      );
      CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries(state, next_attempt_at);
      CREATE TABLE IF NOT EXISTS inbound_replies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL,
        external_message_id TEXT NOT NULL,
        delivery_id INTEGER NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
        sender_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        text TEXT NOT NULL,
        state TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        accepted_at TEXT,
        UNIQUE(channel, external_message_id)
      );
    `);
    const eventColumns = new Set(
      (this.db.pragma('table_info(events)') as Array<{ name: string }>).map((column) => column.name),
    );
    if (!eventColumns.has('answer_text')) this.db.exec('ALTER TABLE events ADD COLUMN answer_text TEXT');
    const deliveryColumns = new Set(
      (this.db.pragma('table_info(deliveries)') as Array<{ name: string }>).map((column) => column.name),
    );
    if (!deliveryColumns.has('lease_token')) this.db.exec('ALTER TABLE deliveries ADD COLUMN lease_token TEXT');
    if (!deliveryColumns.has('lease_expires_at')) this.db.exec('ALTER TABLE deliveries ADD COLUMN lease_expires_at TEXT');
    if (!deliveryColumns.has('reply_token')) this.db.exec('ALTER TABLE deliveries ADD COLUMN reply_token TEXT');
    if (!deliveryColumns.has('reply_expires_at')) this.db.exec('ALTER TABLE deliveries ADD COLUMN reply_expires_at TEXT');
    if (!deliveryColumns.has('reply_thread_id')) this.db.exec('ALTER TABLE deliveries ADD COLUMN reply_thread_id TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_deliveries_lease ON deliveries(state, lease_expires_at)');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_reply_token ON deliveries(reply_token) WHERE reply_token IS NOT NULL');
    this.migrateLegacyClients();
  }

  private migrateLegacyClients(): void {
    const update = this.db.prepare('UPDATE events SET client = ? WHERE lower(client) = ?');
    this.db.transaction(() => {
      for (const [legacy, canonical] of this.extensions.legacyMigrations()) update.run(canonical, legacy);
    })();
  }

  private backfillQoderCliReplyRoutes(ttlMs: number | undefined): void {
    const effectiveTtlMs = Math.max(60_000, Number.isFinite(ttlMs) ? ttlMs! : 30 * 24 * 60 * 60_000);
    const now = Date.now();
    const rows = this.db.prepare(`
      SELECT d.id, d.sent_at, e.client, e.metadata_json
      FROM deliveries d JOIN events e ON e.id = d.event_id
      WHERE d.channel = 'openclaw-qq' AND d.state = 'sent'
        AND d.reply_token IS NULL AND e.client = 'qoder-cli' AND e.status = 'completed'
    `).all() as Array<{ id: number; sent_at: string | null; client: string; metadata_json: string }>;
    const update = this.db.prepare(`
      UPDATE deliveries SET reply_token = ?, reply_expires_at = ?
      WHERE id = ? AND reply_token IS NULL
    `);
    this.db.transaction(() => {
      for (const row of rows) {
        if (!replyContinuationId(row.client, parseMetadata(row.metadata_json))) continue;
        const sentAt = Date.parse(row.sent_at || '');
        if (!Number.isFinite(sentAt)) continue;
        const expiresAt = sentAt + effectiveTtlMs;
        if (expiresAt <= now) continue;
        update.run(
          randomBytes(32).toString('base64url'),
          new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, '+00:00'),
          row.id,
        );
      }
    })();
  }

  private eventRow(row: Record<string, unknown>, includeAnswerText = false): EventRow {
    const { metadata_json, answer_text, ...rest } = row;
    return {
      ...rest,
      live: Number(rest.id) > this.priorEventId,
      client: typeof rest.client === 'string' ? this.extensions.resolve(rest.client) : rest.client,
      ...(includeAnswerText && typeof answer_text === 'string' && answer_text ? { answer_text } : {}),
      metadata: parseMetadata(metadata_json),
    } as unknown as EventRow;
  }

  private deliveryRow(row: Record<string, unknown>, includeAnswerText = false): DeliveryRow {
    const { metadata_json, answer_text, reply_token, reply_expires_at, reply_thread_id: _replyThreadId, ...rest } = row;
    const client = this.extensions.resolve(typeof rest.client === 'string' ? rest.client : null);
    return {
      ...rest,
      client,
      ...(Number(rest.id) <= this.priorDeliveryId && ['pending','claimed','retrying'].includes(String(rest.state))
        ? { state: 'archived', lease_token: null, lease_expires_at: null } : {}),
      ...(includeAnswerText && client.startsWith('custom-') ? { client_label: this.extensions.get(client).label } : {}),
      ...(includeAnswerText && typeof answer_text === 'string' && answer_text ? { answer_text } : {}),
      ...(includeAnswerText ? {
        reply_token: typeof reply_token === 'string' ? reply_token : null,
        reply_expires_at: typeof reply_expires_at === 'string' ? reply_expires_at : null,
      } : {}),
      metadata: parseMetadata(metadata_json),
    } as unknown as DeliveryRow;
  }

  private limit(value: number): number {
    return Math.max(1, Math.min(Number.isFinite(value) ? Math.floor(value) : 100, 500));
  }
}
