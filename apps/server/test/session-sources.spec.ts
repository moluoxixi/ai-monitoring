import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppConfigService } from '../src/config/app-config.service';
import { SessionSourceAccess, SessionSourcesController } from '../src/session-sources/session-sources.controller';
import { SessionSourcesService } from '../src/session-sources/session-sources.service';

let dataRoot: string;
let dir: string;
let file: string;

beforeEach(() => {
  dataRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'source-registry-')));
  dir = join(dataRoot, 'agent');
  file = join(dataRoot, 'session-sources.json');
  mkdirSync(join(dir, 'nested'), { recursive: true });
  vi.stubEnv('AIMONITOR_DATA_ROOT', dataRoot);
  vi.stubEnv('CODEX_HOME', join(dataRoot, 'codex-home'));
  vi.stubEnv('AIMONITOR_CODEX_SESSIONS_PATH', '');
  vi.stubEnv('AIMONITOR_DB_PATH', '');
  vi.stubEnv('AIMONITOR_CLAUDE_DESKTOP_TRANSCRIPTS_PATH', '');
  vi.stubEnv('AIMONITOR_QODER_SESSIONS_PATH', '');
  vi.stubEnv('AIMONITOR_QODER_AUTO_START', '');
  vi.stubEnv('AIMONITOR_SESSION_ROOTS', JSON.stringify([dir, join(dir, 'nested')]));
  vi.stubEnv('AIMONITOR_INGEST_TOKEN', '');
  vi.stubEnv('AIMONITOR_DESKTOP_PICKER', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dataRoot, { recursive: true, force: true });
});

const setup = () => {
  const config = new AppConfigService();
  const sources = new SessionSourcesService(config);
  const readyFor = vi.fn(async (_id: string) => undefined);
  const api = new SessionSourcesController(sources, config, { readyFor } as never);
  const rootId = api.list().roots.find(root => root.path === dir)?.id;
  const rule = {
    version: 1, name: 'Agent', preset: 'custom', root: dir, pattern: '**/test*.jsonl', format: 'jsonl',
    completion: { field: 'done', equals: true }, fields: { sessionId: 'session', turnId: 'turn' },
  };
  return { config, api, sources, readyFor, add: { rule, enabled: true, rootId } };
};

describe('session sources registry', () => {
  it('selects Codex on fresh installs, persists the original cutoff and honors path overrides', () => {
    const { api, config } = setup();
    const live = api.list().sources.filter(item => item.enabled);
    expect(live.map(item => item.id)).toEqual(['codex']);
    expect(live[0]?.rule.root).toBe(join(dataRoot, 'codex-home', 'sessions'));
    expect(live[0]?.baselineAt).toBeGreaterThan(0);
    writeFileSync(config.dbPath, '');
    vi.stubEnv('AIMONITOR_CODEX_SESSIONS_PATH', join(dataRoot, 'override'));
    const next = setup().sources;
    expect(next.legacyAutoStart).toBe(false);
    expect(next.get('codex')?.baselineAt).toBe(live[0]?.baselineAt);
    expect(next.get('codex')?.rule.root).toBe(join(dataRoot, 'override'));
  });

  it('keeps a Compose Qoder mount idle until opted in and respects a later dashboard opt-out', async () => {
    vi.stubEnv('AIMONITOR_QODER_SESSIONS_PATH', dir);
    vi.stubEnv('AIMONITOR_QODER_AUTO_START', '0');
    const mounted = setup().sources.get('qoder-cli')!;
    expect(mounted.rule.root).toBe(dir);
    expect(mounted.enabled).toBe(false);

    vi.stubEnv('AIMONITOR_QODER_AUTO_START', '1');
    const { sources, api } = setup();
    const { id, revision, rule, rootId, enabled } = sources.get('qoder-cli')!;
    expect(enabled).toBe(true);
    await api.save({ id, revision, rule, rootId, enabled: false });
    expect(setup().sources.get(id)?.enabled).toBe(false);
  });

  it('keeps existing desktop readers enabled during upgrade', () => {
    writeFileSync(new AppConfigService().dbPath, '');
    const { sources } = setup();
    expect(sources.legacyAutoStart).toBe(true);
    expect(sources.list().every(source => source.enabled)).toBe(true);
    expect(sources.get('codex')?.baselineAt).toBeUndefined();
  });

  it('previews a draft without granting file access, persisting samples or emitting changes', () => {
    const { api, sources, add } = setup();
    const update = vi.fn();
    sources.subscribe(update);
    const rule = { ...add.rule, root: join(dataRoot, 'not-authorized') };
    const sample = '{"session":"s","turn":1,"done":true,"body":"private sample"}';
    expect(api.preview({ rule, sample, filename: 'test.jsonl' }).results[0]?.hit).toBeTruthy();
    expect(() => sources.save({ ...add, rule })).toThrow(BadRequestException);
    expect(() => sources.save({ ...add, sample })).toThrow(BadRequestException);
    expect(() => sources.save({ ...add, id: 'codex', revision: 0 })).toThrow(BadRequestException);
    expect(update).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).not.toContain('private sample');
  });

  it('waits for the initial directory baseline before reporting a successful save', async () => {
    const { api, add, readyFor } = setup();
    const result = await api.save(add);
    expect(readyFor).toHaveBeenCalledWith(result.sources.at(-1)?.id);
  });

  it('rejects conflicting patterns, stale revisions and removal of builtin sources', () => {
    const { api, add, sources } = setup();
    const update = vi.fn();
    const off = sources.subscribe(update);
    const saved = sources.save(add).sources.at(-1)!;
    expect(saved.notify).toBe(false);
    expect(saved.id).toMatch(/^custom-/);
    const nested = api.list().roots.find(root => root.path === join(dir, 'nested'))!;
    const create = (pattern: string) => sources.save({
      ...add, rootId: nested.id, rule: { ...add.rule, root: nested.path, pattern },
    });
    expect(() => create('test-42.jsonl')).toThrow(ConflictException);
    expect(() => create('tes*.jsonl')).toThrow(ConflictException);
    expect(() => create('other*.jsonl')).not.toThrow();
    expect(() => api.remove('codex', 0)).toThrow(BadRequestException);
    const edit = { ...add, id: saved.id, revision: 1, notify: true };
    off();
    sources.save(edit);
    expect(update).toHaveBeenCalledTimes(2);
    expect(sources.get(saved.id)?.baselineAt).toBe(saved.baselineAt);
    expect(() => sources.save(edit)).toThrow(ConflictException);
    expect(() => api.remove(saved.id, 1)).toThrow(ConflictException);
    const reload = setup();
    expect(reload.sources.get(saved.id)).toMatchObject({ revision: 2, enabled: true, notify: true });
    reload.api.remove(saved.id, 2);
    expect(setup().sources.retired()).toContainEqual({ id: saved.id, name: 'Agent' });
  });

  it('pauses a revoked directory and keeps its identity available', () => {
    const { api, sources, add } = setup();
    const saved = sources.save(add).sources.at(-1)!;
    vi.stubEnv('AIMONITOR_SESSION_ROOTS', '[]');
    const restored = setup().api.list();
    expect(restored.sources.find(s => s.id === saved.id)).toMatchObject({
      enabled: false, diagnostic: expect.stringContaining('目录授权'),
    });
    expect(restored.sources.find(s => s.id === 'codex')?.enabled).toBe(true);
  });

  it('preserves corrupt configuration and handles invalid entries in isolation', () => {
    writeFileSync(file, '{"version":1,"sources":[{}]}');
    expect(setup().sources.get('codex')?.enabled).toBe(true);
    writeFileSync(file, '{bad');
    const { api, sources, add } = setup();
    expect(() => sources.save(add)).toThrow(ServiceUnavailableException);
    expect(readFileSync(file, 'utf8')).toBe('{bad');
    expect(api.list().sources).toHaveLength(3);
  });

  it('protects unauthenticated local management and never opens a picker for remote origins', async () => {
    const { api, config } = setup();
    const access = new SessionSourceAccess(config);
    const makeRequest = (remoteAddress: string, origin: string) => ({
      headers: { host: '127.0.0.1:8787', origin }, socket: { remoteAddress },
    });
    const allowed = (remote: string, origin: string) => access.canActivate({
      switchToHttp: () => ({ getRequest: () => makeRequest(remote, origin) }),
    } as ExecutionContext);
    expect(allowed('127.0.0.1', 'http://127.0.0.1:8787')).toBe(true);
    expect(allowed('127.0.0.1', 'http://example.org')).toBe(false);
    expect(allowed('192.168.0.1', 'http://127.0.0.1:8787')).toBe(false);
    await expect(api.pick(makeRequest('192.168.0.1', 'http://example.org') as never)).rejects.toThrow(ForbiddenException);
  });
});
