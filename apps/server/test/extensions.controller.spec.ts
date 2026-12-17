import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelsService } from '../src/channels/channels.service';
import { DatabaseService } from '../src/database/database.service';
import { ExtensionsController } from '../src/extensions/extensions.controller';
import { ExtensionsService } from '../src/extensions/extensions.service';
import type { ExtensionRuntimeState } from '../src/extensions/extension.types';
import { PlatformScannerService, type PlatformScanSnapshot } from '../src/extensions/platform-scanner.service';
import { SessionSourcesService } from '../src/session-sources/session-sources.service';
import { UserSettingsService } from '../src/settings/user-settings.service';

const state = (detected: boolean): ExtensionRuntimeState => ({
  detected,
  cliAvailable: detected,
  running: false,
  monitorConfigured: false,
  detectionSignals: detected ? ['cli'] : [],
});

const snapshot = (
  scanStatus: PlatformScanSnapshot['scanStatus'],
  detected: string[] = [],
): PlatformScanSnapshot => {
  const platforms = Object.fromEntries([
    'codex-cli', 'codex-desktop', 'claude-cli', 'claude-desktop',
    'qoder-cli', 'qoder-desktop', 'qoder-quest', 'hermes-cli', 'hermes-desktop', 'cursor-cli', 'cursor-desktop',
  ].map((key) => [key, state(detected.includes(key))])) as Record<string, ExtensionRuntimeState>;
  return {
    scanScope: scanStatus === 'unavailable' ? 'unsupported' : 'host',
    scanStatus,
    scannedAt: '2026-08-15T00:00:00.000Z',
    device: { os: 'windows', label: 'Windows', container: false },
    platforms,
  };
};

const makeController = (
  current: PlatformScanSnapshot,
  settings: UserSettingsService,
  options: {
    counts?: Map<string, number>;
    extensions?: ExtensionsService;
    scan?: () => Promise<PlatformScanSnapshot>;
  } = {},
) => {
  const { counts = new Map(), extensions = new ExtensionsService(), scan = async () => current } = options;
  const scanner = { snapshot: vi.fn(() => current), scan } as unknown as PlatformScannerService;
  const channels = { snapshot: vi.fn(async () => []) } as unknown as ChannelsService;
  const database = { countEventsByClient: vi.fn(() => counts) } as unknown as DatabaseService;
  return new ExtensionsController(extensions, channels, database, scanner, settings);
};

const directories: string[] = [];
const directory = () => {
  const path = mkdtempSync(join(tmpdir(), 'ai-monitor-controller-'));
  directories.push(path);
  return path;
};
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

const makeSettings = () => new UserSettingsService(
  { userSettingsPath: join(directory(), 'user-settings.json') } as never,
  new ExtensionsService(),
);

describe('ExtensionsController platform selection', () => {
  it('uses only reliably detected platforms for initial display and configuration', async () => {
    const controller = makeController(snapshot('reliable', ['codex-cli', 'claude-desktop']), makeSettings());
    const result = await controller.list();

    expect(result.configurableExtensions).toEqual(['codex-cli', 'claude-desktop']);
    expect(result.visibleExtensions).toEqual(['codex-cli', 'claude-desktop']);
    expect(result.scanStatus).toBe('reliable');
    expect(result.device.label).toBe('Windows');
    expect(result.visibleEventCount).toBe(0);
  });

  it('falls back to all supported platforms only when host scanning is unavailable', async () => {
    const controller = makeController(snapshot('unavailable'), makeSettings());
    const result = await controller.list();

    expect(result.configurableExtensions).toHaveLength(11);
    expect(result.visibleExtensions).toEqual(result.configurableExtensions);
  });

  it('shows existing sources while discovery is pending, without transiently muting notifications', async () => {
    const current = snapshot('unavailable');
    current.scanScope = 'host';
    current.scannedAt = null;
    const settings = makeSettings();
    const extensions = new ExtensionsService();
    const controller = makeController(current, settings, { counts: new Map([['codex-desktop', 3]]), extensions });
    const result = await controller.list();
    expect(result.visibleExtensions).toEqual(['codex-desktop']);
    expect(extensions.effectiveVisibleKeys(current, settings.snapshot())).toEqual(settings.defaultVisibleExtensions());
    settings.updateVisibleExtensions([], settings.defaultVisibleExtensions());
    expect(extensions.effectiveVisibleKeys(current, settings.snapshot())).toEqual([]);
  });

  it('preserves an explicit empty display preference', async () => {
    const settings = makeSettings();
    settings.updateVisibleExtensions([], settings.defaultVisibleExtensions());
    const controller = makeController(snapshot('reliable', ['codex-cli']), settings);

    const result = await controller.list();

    expect(result.visibleExtensions).toEqual([]);
  });

  it('keeps configured, verified and historical platforms available without inflating detections', async () => {
    const settings = makeSettings();
    settings.markMonitorVerified('hermes-cli', 'hermes');
    const current = snapshot('degraded', ['codex-desktop']);
    current.platforms['claude-cli']!.monitorConfigured = true;
    const counts = new Map([['qoder-quest', 3], ['other', 2]]);
    const controller = makeController(current, settings, { counts });
    const result = await controller.list();
    expect(result.configurableExtensions).toEqual(['codex-desktop', 'claude-cli', 'qoder-quest', 'hermes-cli']);
    expect(result.visibleExtensions).toEqual(result.configurableExtensions);
    expect(result.extensions.filter(card => card.detected).map(card => card.key)).toEqual(['codex-desktop']);
    expect(result.visibleEventCount).toBe(3);
    expect(result.otherEventCount).toBe(2);
    controller.savePreferences({ visibleExtensions: ['qoder-quest'] });
    expect((await controller.list()).visibleExtensions).toEqual(['qoder-quest']);
  });

  it('waits for a manual rescan and retains a saved selection after an installation disappears', async () => {
    const current = snapshot('reliable', ['codex-cli']);
    const scan = async () => {
      await new Promise(resolve => setImmediate(resolve));
      return Object.assign(current, snapshot('reliable', ['claude-desktop']));
    };
    const controller = makeController(current, makeSettings(), { scan });
    controller.savePreferences({ visibleExtensions: ['codex-cli'] });
    const result = await controller.scan();
    expect(result.configurableExtensions).toEqual(['codex-cli', 'claude-desktop']);
    expect(result.visibleExtensions).toEqual(['codex-cli']);
    expect(result.extensions.find(card => card.key === 'codex-cli')?.detected).toBe(false);
  });

  it('reflects live watcher changes without rescanning or disclosing paths, rules and diagnostics', async () => {
    const dataRoot = directory();
    const registry = new SessionSourcesService({
      dataRoot, dbPath: join(dataRoot, 'monitor.db'), sessionRoots: '[]',
      codexSessionsPath: join(dataRoot, 'codex'), claudeDesktopTranscriptsPath: join(dataRoot, 'claude'),
      qoderSessionsPath: join(dataRoot, 'qoder'),
    } as never);
    const extensions = new ExtensionsService(registry);
    const controller = makeController(snapshot('reliable'), makeSettings(), { extensions });
    const { id, revision, rootId, rule, baselineAt } = registry.get('codex')!;
    registry.report(id, { files: 5, diagnostic: 'private path' });
    const active = await controller.list();
    expect(active.sessionSources.find(source => source.id === id)).toEqual({ id, enabled: true, files: 5, baselineAt });
    expect(active.extensions.find(card => card.key === 'codex-cli')).toMatchObject({
      monitorConfigured: true, detected: false, running: false, event_count: 0,
    });
    registry.save({ id, revision, rootId, rule, enabled: false });
    const inactive = await controller.list();
    expect(inactive.extensions.find(card => card.key === 'codex-desktop')?.monitorConfigured).toBe(false);
    expect(inactive.sessionSources.find(source => source.id === id)?.enabled).toBe(false);
    extensions.onModuleDestroy();
  });

  it('rejects a preference outside the currently detected set', () => {
    const settings = makeSettings();
    const controller = makeController(snapshot('reliable', ['codex-cli']), settings);

    expect(() => controller.savePreferences({ visibleExtensions: ['claude-cli'] })).toThrow();
    expect(controller.savePreferences({ visibleExtensions: ['codex-cli'] })).toEqual({ visibleExtensions: ['codex-cli'] });
  });
});
