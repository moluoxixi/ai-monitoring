import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as discovery from '../src/extensions/platform-discovery';
import { PlatformScannerService } from '../src/extensions/platform-scanner.service';

// The only native calls in these fixtures are simulated ps/plutil/PowerShell.
// Redirect system paths too, so results do not depend on the test machine.
const host = vi.hoisted(() => ({
  home: '',
  output: '',
  run: vi.fn<(file: string, args: string[], options: { timeout: number },
    callback: (error: Error | null, output: string) => void) => void>(),
}));
vi.mock('node:child_process', () => ({ execFile: host.run }));
vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(), homedir: () => host.home,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    existsSync: (path: string) => !['/.dockerenv', '/run/.containerenv'].includes(path) && fs.existsSync(path),
  };
});
function localPath(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  return /^\/(Applications|opt|usr)(?:\/|$)/.test(normalized) ? join(host.home, 'system', normalized) : path;
}
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    readdir: (path: string) => fs.readdir(localPath(path)),
    realpath: (path: string) => fs.realpath(localPath(path)),
    stat: (path: string) => fs.stat(localPath(path)),
    access: (path: string, mode: number) => fs.access(localPath(path), mode),
  };
});

function install(path: string) {
  mkdirSync(dirname(localPath(path)), { recursive: true });
  writeFileSync(localPath(path), '# test fixture', { mode: 0o755 });
}

function bundle(app: string, name: string, id = 'com.openai.codex') {
  const path = join(app, 'Contents', 'MacOS', name);
  install(path);
  writeFileSync(localPath(join(app, 'Contents', 'Info.plist')), JSON.stringify({
    CFBundleIdentifier: id, CFBundleExecutable: name,
  }));
  return path.replace(/\\/g, '/');
}

beforeEach(() => {
  host.home = mkdtempSync(join(tmpdir(), 'Test User '));
  host.output = '';
  host.run.mockImplementation((file, args, _options, callback) => {
    const result = file === '/usr/bin/plutil' ? readFileSync(localPath(args.at(-1)!), 'utf8') : host.output;
    callback(null, result);
  });
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.stubEnv('PATH', '/opt/CLI tools');
  vi.stubEnv('LOCALAPPDATA', join(host.home, 'Local'));
  vi.stubEnv('APPDATA', join(host.home, 'Roaming'));
  for (const key of ['NVM_DIR', 'FNM_DIR', 'XDG_DATA_HOME', 'AIMONITOR_SCAN_SCOPE', 'CONTAINER', 'DOCKER_CONTAINER',
    'AIMONITOR_QODER_LOGS_PATH', 'AIMONITOR_HERMES_STATE_PATH', 'AIMONITOR_HERMES_SESSIONS_PATH',
    'AIMONITOR_HERMES_DESKTOP_LOG_PATH']) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  host.run.mockReset();
  rmSync(host.home, { recursive: true, force: true });
});

describe('PlatformScannerService', () => {
  it('always returns a safe, complete support directory', async () => {
    const scanner = new PlatformScannerService({ codexSessionsPath: '' } as never);
    const result = await scanner.scan();

    expect(Object.keys(result.platforms)).toEqual([
      'codex-cli', 'codex-desktop', 'claude-cli', 'claude-desktop',
      'qoder-cli', 'qoder-desktop', 'qoder-quest', 'hermes-cli', 'hermes-desktop', 'cursor-cli', 'cursor-desktop',
    ]);
    for (const state of Object.values(result.platforms)) {
      expect(typeof state.detected).toBe('boolean');
      expect(typeof state.cliAvailable).toBe('boolean');
      expect(typeof state.running).toBe('boolean');
      expect(typeof state.monitorConfigured).toBe('boolean');
      expect(state.detectionSignals.every((signal) => /^[a-z]+$/.test(signal))).toBe(true);
    }
    expect(['reliable', 'degraded', 'unavailable']).toContain(result.scanStatus);
    expect(result.scannedAt).toEqual(expect.any(String));
  });

  it.each([
    ['AIMONITOR_SCAN_SCOPE', 'unsupported', false],
    ['CONTAINER', 'true', true],
  ] as const)('does not inspect mounted applications when %s is set', async (key, value, container) => {
    vi.stubEnv(key, value);
    const scanner = new PlatformScannerService({ codexSessionsPath: host.home } as never);
    scanner.onModuleInit();
    const result = await scanner.scan();
    expect(result.scanScope).toBe('unsupported');
    expect(result.scanStatus).toBe('unavailable');
    expect(result.device.container).toBe(container);
    expect(host.run).not.toHaveBeenCalled();
    expect(Object.values(result.platforms).every(state => !state.detected && !state.monitorConfigured)).toBe(true);
  });

  it('returns an unavailable, complete snapshot if the host scan itself fails', async () => {
    vi.spyOn(discovery, 'hostInventory').mockRejectedValueOnce(new Error('host unavailable'));
    const result = await new PlatformScannerService({} as never).scan();
    expect(result).toMatchObject({ scanStatus: 'unavailable', scanScope: 'host', scannedAt: expect.any(String) });
    expect(Object.values(result.platforms).every(state => !state.detected)).toBe(true);
  });

  it('degrades a failed process query but keeps reliable installation evidence', async () => {
    host.run.mockImplementationOnce((_file, _args, _options, callback) => callback(new Error('ps unavailable'), ''));
    install(join(host.home, '.local/bin/codex'));
    const result = await new PlatformScannerService({} as never).scan();

    expect(result.scanStatus).toBe('degraded');
    expect(result.platforms['codex-cli']).toMatchObject({ detected: true, running: false });
  });

  it('starts once in the background on a fresh install, coalesces concurrent scans and supports a later rescan', async () => {
    let finish!: () => void;
    host.run.mockImplementationOnce((_file, _args, _options, callback) => {
      finish = () => callback(null, '');
    });
    const scanner = new PlatformScannerService({} as never, { legacyAutoStart: false } as never);
    expect(scanner.onModuleInit()).toBeUndefined();
    expect(host.run).toHaveBeenCalledTimes(1);
    expect(scanner.snapshot()).toMatchObject({ scanScope: 'host', scannedAt: null });
    const pending = scanner.scan();
    expect(host.run).toHaveBeenCalledTimes(1);
    finish();
    await pending;
    expect(scanner.snapshot()).toMatchObject({ scanStatus: 'reliable', scannedAt: expect.any(String) });
    expect(scanner.snapshot().platforms['codex-cli']?.detected).toBe(false);
    scanner.onModuleInit();
    expect(host.run).toHaveBeenCalledTimes(1);
    install('/opt/CLI tools/codex');
    expect((await scanner.scan()).platforms['codex-cli']?.detected).toBe(true);
    expect(host.run).toHaveBeenCalledTimes(2);
  });

  it('does not traverse old transcripts at startup even without a session registry', async () => {
    const history = vi.fn(() => host.home);
    const scanner = new PlatformScannerService({
      get codexSessionsPath() { return history(); },
      get claudeDesktopTranscriptsPath() { return history(); },
    } as never);
    scanner.onModuleInit();
    await scanner.scan();
    expect(history).not.toHaveBeenCalled();
  });

  it('recognizes the product identifier and executable of a ChatGPT-named Codex bundle', async () => {
    const path = bundle('/Applications/ChatGPT.app', 'ChatGPT');
    host.output = path;
    const scanner = new PlatformScannerService({} as never);
    const result = await scanner.scan();

    expect(result.device).toEqual({ os: 'macos', label: 'macOS', container: false });
    expect(result.platforms['codex-desktop']).toMatchObject({
      detected: true, running: true, cliAvailable: false, detectionSignals: ['installed', 'running'],
    });
    expect(result.platforms['codex-cli']?.detected).toBe(false);
    expect(host.run.mock.calls.map(([file]) => file)).toEqual(['/bin/ps', '/usr/bin/plutil']);
    host.output = '';
    expect((await scanner.scan()).platforms['codex-desktop']).toMatchObject({
      detected: true, running: false, detectionSignals: ['installed'],
    });
  });

  it('supports a user Codex.app and a relocated app with spaces, ignoring a shared child CLI process', async () => {
    const path = bundle(join(host.home, 'Applications/Codex.app'), 'Codex');
    host.output = path;
    const scanner = new PlatformScannerService({} as never);
    expect((await scanner.scan()).platforms['codex-desktop']?.running).toBe(true);
    host.output = bundle(join(host.home, 'My Apps/OpenAI Codex.app'), 'ChatGPT');
    expect((await scanner.scan()).platforms['codex-desktop']?.running).toBe(true);
    host.output = path.replace('MacOS/Codex', 'Resources/codex');
    const stopped = await scanner.scan();
    expect(stopped.platforms['codex-desktop']?.running).toBe(false);
    expect(stopped.platforms['codex-cli']?.detected).toBe(false);
  });

  it('finds an installed but stopped app with spaces in its name under user Applications', async () => {
    bundle(join(host.home, 'Applications/OpenAI Codex.app'), 'Codex');
    const result = await new PlatformScannerService({} as never).scan();
    expect(result.platforms['codex-desktop']).toMatchObject({ detected: true, running: false });
  });

  it('does not count ordinary ChatGPT, a name-only process or stale sessions/logs as an installation', async () => {
    host.output = [bundle('/Applications/ChatGPT.app', 'ChatGPT', 'com.openai.chat'), 'ChatGPT', 'codex'].join('\n');
    const config = {
      codexSessionsPath: join(host.home, '.codex/sessions'),
      qoderLogsPath: join(host.home, 'Library/Application Support/Qoder/logs'),
      qoderSessionsPath: join(host.home, '.qoder/projects'),
    };
    for (const path of Object.values(config)) mkdirSync(path, { recursive: true });
    writeFileSync(join(config.codexSessionsPath, 'rollout.jsonl'), '{}');
    const result = await new PlatformScannerService(config as never, { legacyAutoStart: false } as never).scan();
    expect(result.platforms['codex-desktop']).toMatchObject({ detected: false, running: false });
    expect(result.platforms['qoder-quest']).toMatchObject({ detected: false, monitorConfigured: false });
    expect(result.platforms['qoder-desktop']).toMatchObject({ detected: false, monitorConfigured: false });
    expect(result.platforms['codex-cli']?.detected).toBe(false);
  });

  it('rejects an incomplete bundle and a different executable in the same bundle', async () => {
    const binary = bundle('/Applications/ChatGPT.app', 'ChatGPT');
    host.output = binary + ' Helper';
    const scanner = new PlatformScannerService({} as never);
    expect((await scanner.scan()).platforms['codex-desktop']?.running).toBe(false);
    rmSync(localPath(binary));
    host.output = binary;
    expect((await scanner.scan()).platforms['codex-desktop']?.detected).toBe(false);
  });

  it('only reports a running Codex CLI for the exact standalone executable', async () => {
    install(join(host.home, '.codex/bin/codex'));
    host.output = join(host.home, '.codex/bin/codex');
    const result = await new PlatformScannerService({} as never).scan();
    expect(result.platforms['codex-cli']).toMatchObject({ detected: true, running: true, cliAvailable: true });
    expect(result.platforms['codex-desktop']?.detected).toBe(false);
  });

  it('finds the fnm default alias from Finder without scanning other aliases or starting a shell', async () => {
    vi.stubEnv('PATH', '/usr/bin:/bin:/usr/sbin:/sbin');
    const fnm = join(host.home, '.local/share/fnm');
    const installation = join(fnm, 'node-versions/v24.0.0/installation');
    install(join(installation, 'bin/codex'));
    install(join(fnm, 'aliases/project/bin/claude'));
    const scanner = new PlatformScannerService({} as never);
    expect((await scanner.scan()).platforms['codex-cli']?.detected).toBe(false);
    symlinkSync(installation, join(fnm, 'aliases/default'), 'junction');
    const result = await scanner.scan();
    expect(result.platforms['codex-cli']).toMatchObject({ detected: true, cliAvailable: true, running: false });
    expect(result.platforms['codex-desktop']?.detected).toBe(false);
    expect(result.platforms['claude-cli']?.detected).toBe(false);
    expect(host.run.mock.calls.map(([file]) => file)).toEqual(['/bin/ps', '/bin/ps']);
  });

  it('checks absolute fnm overrides and rejects bundled binaries behind links', async () => {
    const root = join(host.home, 'Custom fnm');
    vi.stubEnv('FNM_DIR', root);
    vi.stubEnv('XDG_DATA_HOME', 'relative');
    expect(await discovery.cliDirectories()).not.toContain(join('relative', 'fnm/aliases/default/bin'));
    const alias = join(root, 'aliases/default');
    const app = join(host.home, 'My Apps/Codex.app/Contents/Resources');
    install(join(app, 'codex'));
    mkdirSync(alias, { recursive: true });
    symlinkSync(app, join(alias, 'bin'), 'junction');
    mkdirSync(join(host.home, '.codex'));
    symlinkSync(app, join(host.home, '.codex/bin'), 'junction');
    host.output = join(app, 'codex');
    const scanner = new PlatformScannerService({} as never);
    expect((await scanner.scan()).platforms['codex-cli']).toMatchObject({ detected: false, cliAvailable: false });
    rmSync(join(alias, 'bin'));
    install(join(alias, 'bin/codex'));
    expect((await scanner.scan()).platforms['codex-cli']).toMatchObject({ detected: true, running: false });
  });

  it('checks common GUI-excluded CLI locations without launching a CLI or accepting a directory', async () => {
    install('/opt/homebrew/bin/codex');
    install(join(host.home, '.local/bin/claude'));
    install(join(host.home, '.nvm/versions/node/v22.1.2/bin/qodercli'));
    mkdirSync(localPath('/opt/CLI tools/cursor-agent'), { recursive: true });
    host.output = '/Applications/Hermes.app/Contents/MacOS/Hermes';
    const result = await new PlatformScannerService({} as never).scan();

    expect(result.platforms['codex-cli']?.cliAvailable).toBe(true);
    expect(result.platforms['codex-desktop']?.detected).toBe(false);
    expect(result.platforms['claude-cli']?.cliAvailable).toBe(true);
    expect(result.platforms['qoder-cli']?.cliAvailable).toBe(true);
    expect(result.platforms['cursor-cli']?.cliAvailable).toBe(false);
    expect(result.platforms['hermes-cli']?.running).toBe(false);
    expect(result.platforms['hermes-desktop']?.running).toBe(true);
    expect(host.run.mock.calls.map(([file]) => file)).toEqual(['/bin/ps']);
  });

  it('preserves Windows package, registry and process detection with a single native query', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    host.output = [
      'path:C:\\User Profile\\Local\\hermes\\hermes-agent\\apps\\desktop\\release\\win-unpacked\\Hermes.exe',
      'package:OpenAI.Codex', 'product:Qoder IDE (User)',
    ].join('\r\n');
    const result = await new PlatformScannerService({} as never).scan();
    expect(result.platforms['hermes-cli']?.running).toBe(false);
    expect(result.platforms['hermes-desktop']?.running).toBe(true);
    expect(result.platforms['codex-desktop']?.detected).toBe(true);
    expect(result.platforms['qoder-desktop']?.detected).toBe(true);
    expect(host.run).toHaveBeenCalledTimes(1);
    expect(host.run.mock.calls[0]?.[0]).toMatch(/powershell\.exe$/);
  });

  it('requires the Cursor hook to name the matching runtime', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-cursor-scan-'));
    try {
      const adapterDirectory = join(directory, 'scripts', 'hooks');
      mkdirSync(adapterDirectory, { recursive: true });
      writeFileSync(join(adapterDirectory, 'cursor_event_adapter.py'), '# fixture\n');
      const configPath = join(directory, 'hooks.json');
      writeFileSync(configPath, JSON.stringify({ hooks: {
        stop: [{ type: 'command', command: 'python cursor_event_adapter.py --runtime desktop' }],
        postToolUseFailure: [{ type: 'command', command: 'python cursor_event_adapter.py --runtime desktop' }],
      } }));
      const scanner = new PlatformScannerService({ projectRoot: directory } as never);
      const configured = scanner as unknown as {
        jsonHooksConfigured: (path: string, adapter: string, events: string[], required?: string) => Promise<boolean>;
      };

      expect(await configured.jsonHooksConfigured(
        configPath, 'cursor_event_adapter.py', ['stop', 'postToolUseFailure'], '--runtime desktop',
      )).toBe(true);
      expect(await configured.jsonHooksConfigured(
        configPath, 'cursor_event_adapter.py', ['stop', 'postToolUseFailure'], '--runtime cli',
      )).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('requires Qoder sessions for CLI and both sessions and logs for Desktop and Quest', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-qoder-scan-'));
    const logs = join(directory, 'logs');
    try {
      const scanner = new PlatformScannerService({ qoderSessionsPath: directory, qoderLogsPath: logs } as never);
      const configured = scanner as unknown as {
        monitorConfigured: (key: string, probe: { monitorPaths: string[] }) => Promise<boolean>;
      };

      expect(await configured.monitorConfigured('qoder-cli', { monitorPaths: [] })).toBe(true);
      expect(await configured.monitorConfigured('qoder-desktop', { monitorPaths: [] })).toBe(false);
      expect(await configured.monitorConfigured('qoder-quest', { monitorPaths: [] })).toBe(false);
      mkdirSync(logs);
      expect(await configured.monitorConfigured('qoder-desktop', { monitorPaths: [] })).toBe(true);
      expect(await configured.monitorConfigured('qoder-quest', { monitorPaths: [] })).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('requires the Hermes CLI hook to assert its runtime', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-hermes-scan-'));
    try {
      const adapterDirectory = join(directory, 'scripts', 'hooks');
      mkdirSync(adapterDirectory, { recursive: true });
      writeFileSync(join(adapterDirectory, 'hermes_event_adapter.py'), '# fixture\n');
      const configPath = join(directory, 'config.yaml');
      const config = (runtime: string): string => [
        'hooks_auto_accept: true',
        'hooks:',
        '  on_session_end:',
        `    - command: python hermes_event_adapter.py${runtime}`,
        '  api_request_error:',
        `    - command: python hermes_event_adapter.py${runtime}`,
        '',
      ].join('\n');
      const scanner = new PlatformScannerService({ projectRoot: directory } as never);
      const configured = scanner as unknown as { hermesHooksConfigured: (path: string) => Promise<boolean> };

      writeFileSync(configPath, config(' --runtime cli'));
      expect(await configured.hermesHooksConfigured(configPath)).toBe(true);
      writeFileSync(configPath, config(''));
      expect(await configured.hermesHooksConfigured(configPath)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('recognizes only transcripts with a top-level Claude Desktop entrypoint', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'ai-monitor-claude-desktop-scan-'));
    try {
      const nested = join(directory, 'project');
      mkdirSync(nested, { recursive: true });
      const transcript = join(nested, 'session.jsonl');
      const scanner = new PlatformScannerService({
        claudeDesktopTranscriptsPath: directory,
      } as never);
      const configured = scanner as unknown as {
        monitorConfigured: (key: string, probe: { monitorPaths: string[] }) => Promise<boolean>;
      };

      writeFileSync(transcript, `${JSON.stringify({
        type: 'user',
        entrypoint: 'claude-code',
        message: { content: 'literal claude-desktop-3p text is not a source marker' },
      })}\n`);
      expect(await configured.monitorConfigured('claude-desktop', { monitorPaths: [] })).toBe(false);

      writeFileSync(transcript, `${JSON.stringify({
        type: 'user',
        entrypoint: 'claude-desktop-3p',
        message: { content: 'desktop prompt' },
      })}\n`);
      expect(await configured.monitorConfigured('claude-desktop', { monitorPaths: [] })).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
