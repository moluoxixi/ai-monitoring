// Run from the repository root after building @ai-monitor/server at 1c0f797.
// Uses synthetic files, a throwaway database and a loopback-only HTTP sink.
'use strict';
const fs = require('node:fs');
const { join, dirname, basename } = require('node:path');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { createRequire } = require('node:module');
const assert = require('node:assert/strict');
const fromRepo = createRequire(join(process.cwd(), 'package.json'));
const { watch } = fromRepo('chokidar');
const server = name => fromRepo('./apps/server/dist/' + name);
const { CodexSessionWatcherService } = server('events/codex-session-watcher.service');
const { EventIngestionService } = server('events/event-ingestion.service');
const { EventsController } = server('events/events.controller');
const { DatabaseService } = server('database/database.service');
const { ExtensionsService } = server('extensions/extensions.service');
const { UserSettingsService } = server('settings/user-settings.service');

const now = () => performance.now();
const round = value => Number(value.toFixed(2));
const stats = times => {
  const sorted = [...times].sort((a, b) => a - b);
  const p = q => round(sorted[Math.ceil(q * sorted.length) - 1]);
  return { n: times.length, medianMs: p(0.5), p95Ms: p(0.95), maxMs: p(1) };
};
const line = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';
const meta = id => line('session_meta', { id, source: 'cli', originator: 'codex_cli_rs' });
const finish = turn_id => line('event_msg', { type: 'task_complete', turn_id, last_agent_message: 'done' });
const ask = () => line('event_msg', { type: 'user_message', message: 'test prompt' });
const thread = '00000000-0000-4000-8000-123456789abc';
const nsamples = 40;
const cases = [100, 10000];

function pipeline(root) {
  const config = {
    codexSessionsPath: join(root, 'sessions'), codexBackfillMinutes: 120, answerCaptureGraceMs: 1500,
    dbPath: join(root, 'monitor.db'), userSettingsPath: join(root, 'settings.json'),
  };
  const extensions = new ExtensionsService();
  const channels = { deliveryChannels: () => ['benchmark'] };
  const db = new DatabaseService(config, extensions);
  const settings = new UserSettingsService(config, extensions);
  const ingestion = new EventIngestionService(db, config, extensions, settings);
  const controller = new EventsController(db, channels, extensions, ingestion);
  const watcher = () => new CodexSessionWatcherService(config, channels, ingestion);
  return { db, ingestion, controller, watcher, sessions: config.codexSessionsPath };
}

function populate(sessions, count) {
  for (let i = 0; i < count; i++) {
    const dir = join(sessions, '2026', '01', String(1 + i % 28).padStart(2, '0'));
    fs.mkdirSync(dir, { recursive: true });
    const id = i === 0 ? thread : 'old-' + i;
    fs.writeFileSync(join(dir, 'rollout-' + id + '.jsonl'), meta(id));
  }
  return join(sessions, '2026', '01', '01', 'rollout-' + thread + '.jsonl');
}

// Only the Python adapter and its helper are copied. No .env, targets or client configuration.
function setupNotify(root, controller) {
  fs.mkdirSync(join(root, 'scripts'));
  fs.writeFileSync(join(root, 'scripts', '__init__.py'), '');
  for (const name of ['codex_notify_multiplexer.py', 'codex_session_identity.py']) {
    fs.copyFileSync(join('scripts', name), join(root, 'scripts', name));
  }
  let lastAccepted;
  const http = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/events') return res.writeHead(404).end();
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const event = JSON.parse(body);
      assert.equal(event.metadata.thread_id, thread);
      const result = controller.ingest(event);
      lastAccepted = event.metadata.turn_id;
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(400).end();
      console.error(e.message);
    }
  });
  const run = async id => {
    lastAccepted = undefined;
    const payload = {
      type: 'agent-turn-complete', 'thread-id': thread, 'turn-id': id,
      'input-messages': ['test prompt'], 'last-assistant-message': 'done'
    };
    const proc = spawn(process.env.PYTHON || 'python', ['-m', 'scripts.codex_notify_multiplexer', JSON.stringify(payload)], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
      env: {
        ...process.env, CODEX_HOME: root, AIMONITOR_INGEST_TOKEN: '',
        AIMONITOR_URL: 'http://127.0.0.1:' + http.address().port + '/api/events'
      },
    });
    const [code] = await once(proc, 'exit');
    assert.equal(code, 0);
    assert.equal(lastAccepted, id, 'the Python adapter exited without a successful POST');
  };
  return { http, run };
}

function coalesce(sync) {
  let timer, recheck, failure, busy = false, dirty = false;
  const schedule = () => {
    dirty = true;
    if (busy || timer || failure) return;
    timer = setTimeout(async () => {
      timer = undefined;
      busy = true;
      dirty = false;
      try { await sync(); }
      catch (error) { failure = error; }
      finally { busy = false; if (dirty) schedule(); }
    }, 10);
  };
  const wake = () => {
    schedule();
    // Chokidar 4 throttles change for 50ms without awaitWriteFinish.
    clearTimeout(recheck);
    recheck = setTimeout(schedule, 55);
  };
  const close = async () => {
    clearTimeout(recheck);
    while (busy) await sleep(1);
    clearTimeout(timer);
    if (failure) throw failure;
  };
  return { wake, close };
}

async function measure(p, path, mode, notify) {
  const service = p.watcher();
  const times = [];
  let pending;
  const original = p.ingestion.ingest;
  p.ingestion.ingest = function(event, ...args) {
    const result = original.call(this, event, ...args);
    if (pending && event.metadata.turn_id === pending.id) pending.resolve(now());
    return result;
  };
  let close = async () => { };
  let readyMs;
  try {
    const start = now();
    if (mode === 'current') {
      service.onModuleInit();
      close = () => service.onModuleDestroy();
      await once(service.watcher, 'ready');
      await service.queue;
    }
    if (mode === 'chokidar' || mode === 'directory') {
      // Isolate the scheduling change. Same parser, ingestion and SQLite as the baseline.
      const { wake, close: stop } = coalesce(() => service.syncFile(path));
      const handles = [];
      close = async () => {
        await Promise.all(handles.map(h => h.close()));
        await stop();
      };
      if (mode === 'chokidar') {
        const changes = watch(p.sessions, { ignoreInitial: true, followSymlinks: false, awaitWriteFinish: false });
        handles.push(changes);
        changes.on('change', file => { if (file === path) wake(); });
        await once(changes, 'ready');
      } else {
        // Pre-existing tree only. Production also needs directory discovery and recovery.
        function attach(dir) {
          handles.push(fs.watch(dir, (_, file) => {
            if (dir === dirname(path) && (!file || file === basename(path))) wake();
          }));
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.isDirectory()) attach(join(dir, entry.name));
          }
        }
        attach(p.sessions);
      }
      await service.syncFile(path);
    }
    if (mode !== 'notify') readyMs = round(now() - start);
    for (let i = -2; i < nsamples; i++) {
      const id = mode + '-' + i;
      const observed = new Promise(resolve => { pending = { id, resolve }; });
      const timer = setTimeout(() => pending.resolve(null), 5000);
      const bytes = ask() + finish(id);
      const before = now();
      if (mode === 'notify') await notify(id);
      else fs.appendFileSync(path, bytes);
      const at = await observed;
      clearTimeout(timer);
      assert.notEqual(at, null, 'missed ' + id);
      if (i >= 0) times.push(at - before);
      pending = undefined;
      const row = p.db.listEvents(1)[0];
      assert.equal(row.metadata.turn_id, id);
      assert.equal(p.db.getDeliveriesForEvent(row.id).length, 1);
      await sleep(15);
    }
    return { readyMs, ...stats(times) };
  } finally {
    await close();
    p.ingestion.ingest = original;
  }
}

function scan(p) {
  const service = p.watcher();
  const full = [];
  const files = [...service.captureStartupFiles(p.sessions).keys()];
  const hot = files.slice(0, 32);
  const subset = [];
  for (let i = -2; i < 20; i++) {
    const start = now();
    service.captureStartupFiles(p.sessions);
    const mid = now();
    for (const file of hot) fs.statSync(file);
    const end = now();
    if (i >= 0) { full.push(mid - start); subset.push(end - mid); }
  }
  return { files: files.length, full: stats(full), stat32: stats(subset) };
}

async function probe(root, p, path, notify) {
  const service = p.watcher();
  const id = 'dual-source';
  fs.appendFileSync(path, ask() + finish(id));
  await service.syncFile(path);
  await notify(id);
  const duplicate = p.db.listEvents(10).filter(row => row.metadata.turn_id === id);
  assert.ok(duplicate.some(row => row.source === 'codex-session'), 'missing file event');
  const fork = join(root, 'fork.jsonl');
  fs.writeFileSync(fork,
    line('session_meta', { id: 'branch', session_id: 'root', forked_from_id: 'root', source: 'cli' }) +
    line('event_msg', { type: 'task_started', turn_id: 'branch-turn', started_at: Math.floor(Date.now() / 1000) }) +
    ask() + finish('branch-turn'));
  await service.syncFile(fork);
  const branch = p.db.listEvents(1)[0];
  assert.equal(branch.metadata.turn_id, 'branch-turn');
  const forkThread = branch.metadata.thread_id;
  const large = join(root, 'large.jsonl');
  const filler = line('response_item', { type: 'function_call_output', output: 'x'.repeat(4096) });
  fs.writeFileSync(large, meta('large') + finish('early') + filler.repeat(8192) + finish('late'));
  const before = now();
  await service.syncFile(large);
  const firstReadMs = round(now() - before);
  const recovered = p.db.listEvents(10).filter(row => row.metadata.thread_id === 'large');
  return {
    dualSourceKeys: duplicate.map(row => row.source_event_id),
    deliveries: duplicate.reduce((n, row) => n + p.db.getDeliveriesForEvent(row.id).length, 0),
    forkThread, large: { size: fs.statSync(large).size, firstReadMs, recovered: recovered.map(row => row.metadata.turn_id) }
  };
}

async function main() {
  const output = { platform: process.platform, node: process.version, results: [] };
  for (const count of cases) {
    const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'ai-monitor-bench-'));
    const p = pipeline(root);
    const { http, run } = setupNotify(root, p.controller);
    try {
      const path = populate(p.sessions, count);
      const row = { scan: scan(p) };
      http.listen(0, '127.0.0.1');
      await once(http, 'listening');
      for (const mode of ['current', 'chokidar', 'directory', 'notify']) {
        fs.writeFileSync(path, meta(thread));
        row[mode] = await measure(p, path, mode, run);
        console.error(count, mode, row[mode]);
      }
      if (count === cases[0]) row.probes = await probe(root, p, path, run);
      output.results.push(row);
    } finally {
      http.close();
      p.db.onModuleDestroy();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify(output, null, 2));
}

// This fixture covers a bounded active set in pre-existing directories.
// Deliberately drop all OS notifications for the final append.
async function recovery() {
  const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'ai-monitor-recovery-'));
  const p = pipeline(root);
  const service = p.watcher();
  const paths = Array.from({ length: 32 }, (_, i) => join(p.sessions, i === 0 ? '2022' : '2026', '01', '01', i + '.jsonl'));
  const starts = new Map();
  const seen = new Map();
  const original = p.ingestion.ingest;
  p.ingestion.ingest = function(event, ...args) {
    const result = original.call(this, event, ...args);
    const id = event.metadata.turn_id;
    assert.ok(!seen.has(id), 'duplicate ' + id);
    seen.set(id, now() - starts.get(id));
    return result;
  };
  const handles = [], tasks = new Map();
  let drop = false;
  try {
    for (const [i, path] of paths.entries()) {
      fs.mkdirSync(dirname(path), { recursive: true });
      fs.writeFileSync(path, meta('thread-' + i));
      await service.syncFile(path);
      tasks.set(path, coalesce(() => service.syncFile(path)));
    }
    for (const dir of new Set(paths.map(dirname))) {
      handles.push(fs.watch(dir, (_, file) => {
        if (!drop && file) tasks.get(join(dir, file))?.wake();
      }));
    }
    const rounds = 12;
    const cpu = process.cpuUsage();
    const begin = now();
    const count = paths.length * rounds;
    for (let n = 0; n < rounds; n++) {
      const tails = paths.map((path, i) => {
        const id = i + '-' + n;
        const bytes = Buffer.from(ask() + line('event_msg', { type: 'task_complete', turn_id: id, last_agent_message: '完成 ' + id }));
        const cut = bytes.indexOf('完') + 1;
        starts.set(id, NaN);
        fs.appendFileSync(path, bytes.subarray(0, cut));
        return () => {
          assert.ok(!seen.has(id), 'consumed an incomplete line');
          starts.set(id, now());
          fs.appendFileSync(path, bytes.subarray(cut));
        };
      });
      await sleep(25);
      tails.forEach(finishWrite => finishWrite());
      await sleep(45);
    }
    const deadline = now() + 3000;
    while (seen.size < count && now() < deadline) await sleep(5);
    const elapsedMs = round(now() - begin);
    const usage = process.cpuUsage(cpu);
    assert.equal(seen.size, count);
    const burst = stats([...seen.values()]);
    await sleep(150);
    drop = true;
    const path = paths[0];
    starts.set('dropped', now());
    fs.appendFileSync(path, ask() + finish('dropped'));
    await sleep(2000);
    assert.equal(seen.size, count);
    // Simulate the next scheduled 2s reconciliation tick for tracked files.
    for (const file of paths) {
      if ((await fs.promises.stat(file)).size !== service.files.get(file).offset) tasks.get(file).wake();
    }
    const stop = now() + 3000;
    while (!seen.has('dropped') && now() < stop) await sleep(5);
    assert.equal(seen.size, count + 1);
    assert.equal(p.db.stats().events, count + 1);
    assert.equal(p.db.stats().pending, count + 1);
    for (const event of p.db.listEvents(500)) {
      assert.ok(seen.has(event.metadata.turn_id));
      const id = event.metadata.turn_id;
      const i = id === 'dropped' ? 0 : Number(id.split('-')[0]);
      assert.equal(event.metadata.thread_id, 'thread-' + i);
      assert.equal(p.db.getEvent(event.id, true).answer_text, id === 'dropped' ? 'done' : '完成 ' + id);
      assert.equal(p.db.getDeliveriesForEvent(event.id).length, 1);
    }
    console.log(JSON.stringify({
      files: paths.length, rounds, burst, elapsedMs, nodeCpuMsIncludingWriter: round((usage.user + usage.system) / 1000),
      recoveredAfterSimulatedTickMs: round(seen.get('dropped')), events: p.db.stats().events, pending: p.db.stats().pending,
    }, null, 2));
  } finally {
    handles.forEach(handle => handle.close());
    await Promise.all([...tasks.values()].map(task => task.close()));
    p.db.onModuleDestroy();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

(process.argv.includes('--recovery') ? recovery() : main()).catch(e => { console.error(e); process.exitCode = 1; });
