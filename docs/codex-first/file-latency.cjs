// Run after npm run build. A real file reader, rules registry and SQLite outbox
// with one synthetic channel. No channel provider, delivery worker or HTTP server.
'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const server = name => require('../../apps/server/dist/' + name);
const { SessionSourcesService } = server('session-sources/session-sources.service');
const { CodexSessionWatcherService } = server('events/codex-session-watcher.service');
const { EventIngestionService } = server('events/event-ingestion.service');
const { DatabaseService } = server('database/database.service');
const { ExtensionsService } = server('extensions/extensions.service');
const { UserSettingsService } = server('settings/user-settings.service');
const { PlatformScannerService } = server('extensions/platform-scanner.service');
const line = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';

async function run(files, active = 1) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ai-monitor-latency-')));
  const sessions = join(root, 'sessions');
  const config = {
    dataRoot: root, dbPath: join(root, 'monitor.db'), userSettingsPath: join(root, 'settings.json'),
    codexSessionsPath: sessions, claudeDesktopTranscriptsPath: join(root, 'claude'),
    qoderSessionsPath: join(root, 'qoder'), codexBackfillMinutes: 120, answerCaptureGraceMs: 1500,
  };
  for (let i = 0; i < files; i++) {
    const path = join(sessions, '2026', '01', String(i % 28 + 1));
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'rollout-' + i + '.jsonl'), line('session_meta', { id: 'thread-' + i, source: 'cli' }));
  }
  const targets = Array.from({ length: active }, (_, i) =>
    join(sessions, '2026', '01', String(i % 28 + 1), 'rollout-' + i + '.jsonl'));
  // Keep the synthetic history outside the file timestamp rounding window.
  await sleep(2100);
  const registry = new SessionSourcesService(config);
  const extensions = new ExtensionsService(registry);
  const db = new DatabaseService(config, extensions);
  const settings = new UserSettingsService(config, extensions);
  const scanner = new PlatformScannerService(config, registry);
  const ingestion = new EventIngestionService(db, config, extensions, settings, scanner);
  const channels = { deliveryChannels: () => ['benchmark'] };
  const watcher = new CodexSessionWatcherService(config, channels, ingestion, registry, db);
  const times = [];
  const pending = new Map();
  const original = db.insertEvent.bind(db);
  db.insertEvent = (...args) => {
    const result = original(...args);
    if (result[1]) pending.get(args[0].metadata.thread_id)?.();
    return result;
  };
  try {
    const started = performance.now();
    watcher.onModuleInit();
    await once(watcher.watcher, 'ready', { signal: AbortSignal.timeout(60000) });
    const readyMs = performance.now() - started;
    for (let i = 0; i < 40; ++i) {
      const text = line('event_msg', { type: 'task_started', turn_id: 'turn-' + i })
        + line('event_msg', { type: 'task_complete', turn_id: 'turn-' + i, last_agent_message: 'done' });
      // Issue the whole batch without an intervening wait. Each write has its own clock.
      await Promise.all(targets.map((path, j) => new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Missing turn ' + i)), 5000);
        const start = performance.now();
        const thread = 'thread-' + j;
        pending.set(thread, () => {
          times.push(performance.now() - start);
          clearTimeout(timeout);
          pending.delete(thread);
          resolve();
        });
        appendFileSync(path, text);
      })));
      await sleep(90);
    }
    assert.equal(db.stats().events, 40 * active);
    assert.equal(db.stats().pending, 40 * active);
    times.sort((a, b) => a - b);
    const percentile = p => +times[Math.ceil(p * times.length) - 1].toFixed(2);
    return { files, active, readyMs: +readyMs.toFixed(1), n: times.length,
      medianMs: percentile(.5), p95Ms: percentile(.95), maxMs: percentile(1) };
  } finally {
    await watcher.onModuleDestroy();
    ingestion.onModuleDestroy();
    db.onModuleDestroy();
    extensions.onModuleDestroy();
    rmSync(root, { recursive: true, force: true });
  }
}

(async () => {
  const results = [];
  if (process.argv.includes('--burst')) results.push(await run(10000, 32));
  else for (const count of [100, 10000]) results.push(await run(count));
  console.log(JSON.stringify({ platform: process.platform, node: process.version, results }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });
