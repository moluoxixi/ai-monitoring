import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { load as parseYaml } from 'js-yaml';
import { SessionSourcesService } from '../session-sources/session-sources.service';
import { AppConfigService } from '../config/app-config.service';
import { hasClaudeDesktopEntrypoint } from '../events/claude-desktop-transcript';
import type { DeviceInfo, ExtensionRuntimeState } from './extension.types';
import {
  cliDirectories, executable, findCommand, hostInventory, macCodexExecutables, normalizePath, standaloneExecutable,
} from './platform-discovery';

export interface PlatformScanSnapshot {
  scanScope: 'host' | 'unsupported';
  scanStatus: 'reliable' | 'degraded' | 'unavailable';
  scannedAt: string | null;
  device: DeviceInfo;
  platforms: Record<string, ExtensionRuntimeState>;
}

type Probe = {
  commands: string[];
  executables: string[];
  processPathFragments?: string[];
  appxPackageNames?: string[];
  installedProductNames?: string[];
  monitorPaths: string[];
  monitorKind: 'sessions' | 'hooks' | 'config';
};

const EMPTY_STATE: ExtensionRuntimeState = {
  detected: false,
  cliAvailable: false,
  running: false,
  monitorConfigured: false,
  detectionSignals: [],
};

const envPath = (root: string | undefined, ...segments: string[]): string => root ? join(root, ...segments) : '';
const actualContainerMarker = (): boolean => Boolean(
  process.env.DOCKER_CONTAINER === 'true'
  || process.env.CONTAINER === 'true'
  || existsSync('/.dockerenv')
  || existsSync('/run/.containerenv'),
);
const containerMarker = (): boolean => Boolean(process.env.AIMONITOR_SCAN_SCOPE === 'unsupported' || actualContainerMarker());

const supportedKeys = [
  'codex-cli', 'codex-desktop', 'claude-cli', 'claude-desktop',
  'qoder-cli', 'qoder-desktop', 'qoder-quest', 'hermes-cli', 'hermes-desktop',
  'cursor-cli', 'cursor-desktop',
];

const emptyPlatforms = (): Record<string, ExtensionRuntimeState> => Object.fromEntries(
  supportedKeys.map((key) => [key, { ...EMPTY_STATE, detectionSignals: [] }]),
);

async function somePath(paths: string[], matches: (path: string) => Promise<boolean>): Promise<boolean> {
  for (const path of paths) {
    if (path && await matches(path)) return true;
  }
  return false;
}

async function readConfig(path: string): Promise<string> {
  const file = await stat(path);
  return file.isFile() && file.size <= 1024 * 1024 ? readFile(path, 'utf8') : '';
}

const deviceInfo = (): DeviceInfo => {
  const os = process.platform === 'win32' ? 'windows'
    : process.platform === 'darwin' ? 'macos'
      : process.platform === 'linux' ? 'linux' : 'other';
  return {
    os,
    label: os === 'windows' ? 'Windows' : os === 'macos' ? 'macOS' : os === 'linux' ? 'Linux' : '其他设备',
    container: actualContainerMarker(),
  };
};

const createProbes = (platform: NodeJS.Platform): Record<string, Probe> => {
  const mac = platform === 'darwin';
  const localAppData = mac ? join(homedir(), 'Library', 'Application Support') : process.env.LOCALAPPDATA;
  const app = (name: string, binary: string): string[] => mac
    ? [join('/Applications', `${name}.app`, 'Contents', 'MacOS', binary), join(homedir(), 'Applications', `${name}.app`, 'Contents', 'MacOS', binary)]
    : [envPath(localAppData, 'Programs', name, `${binary}.exe`)];
  const appFragment = (name: string): string[] => mac
    ? [`/applications/${name.toLowerCase()}.app/contents/macos/`]
    : [`/windowsapps/${name.toLowerCase()}_`];
  const appSupport = (...segments: string[]): string => join(localAppData || '', ...segments);

  return {
  'codex-cli': {
    // Codex Desktop spawns a shared codex process. Only count a standalone CLI.
    commands: ['codex'], executables: [join(homedir(), '.codex', 'bin', mac ? 'codex' : 'codex.exe')],
    monitorPaths: [join(homedir(), '.codex', 'config.toml')], monitorKind: 'hooks',
  },
  'codex-desktop': {
    commands: [], executables: mac ? [] : app('Codex', 'Codex'),
    processPathFragments: mac ? [] : appFragment('openai.codex'),
    appxPackageNames: mac ? [] : ['openai.codex'],
    monitorPaths: [], monitorKind: 'sessions',
  },
  'claude-cli': {
    commands: ['claude'], executables: mac ? [join(homedir(), '.claude/local/claude')] : [],
    monitorPaths: [join(homedir(), '.claude', 'settings.json')],
    monitorKind: 'hooks',
  },
  'claude-desktop': {
    commands: [], executables: app('Claude', 'Claude'), processPathFragments: appFragment('claude'), appxPackageNames: mac ? [] : ['claude'],
    monitorPaths: [], monitorKind: 'sessions',
  },
  'qoder-cli': {
    commands: ['qoder', 'qodercli'], executables: [join(homedir(), '.qoder', 'bin', 'qodercli', mac ? 'qodercli' : 'qodercli.exe')],
    monitorPaths: [join(homedir(), '.qoder', 'projects')],
    monitorKind: 'sessions',
  },
  'qoder-desktop': {
    commands: [], executables: app('Qoder', 'Qoder'), processPathFragments: appFragment('qoder'), installedProductNames: mac ? [] : ['qoder ide (user)'],
    monitorPaths: [join(homedir(), '.qoder', 'projects')], monitorKind: 'sessions',
  },
  'qoder-quest': {
    // Quest sessions are not distinguishable from the desktop process by
    // executable name. Never report a generic qoder.exe as Quest.
    commands: [], executables: [],
    monitorPaths: [join(homedir(), '.qoder', 'projects')], monitorKind: 'sessions',
  },
  'hermes-cli': {
    commands: ['hermes'], executables: [mac ? join(homedir(), '.hermes', 'bin', 'hermes') : envPath(process.env.LOCALAPPDATA, 'hermes', 'hermes-agent', 'venv', 'Scripts', 'hermes.exe')],
    processPathFragments: mac ? ['/.hermes/bin/hermes'] : ['\\hermes-agent\\venv\\scripts\\hermes.exe'],
    monitorPaths: [mac ? join(homedir(), 'Library', 'Application Support', 'hermes', 'config.yaml') : envPath(process.env.LOCALAPPDATA, 'hermes', 'config.yaml'), join(homedir(), '.hermes', 'config.yaml')],
    monitorKind: 'config',
  },
  'hermes-desktop': {
    commands: [], executables: mac
      ? app('Hermes', 'Hermes')
      : [envPath(process.env.LOCALAPPDATA, 'Programs', 'Hermes', 'Hermes.exe'), envPath(process.env.LOCALAPPDATA, 'hermes', 'hermes-agent', 'apps', 'desktop', 'release', 'win-unpacked', 'Hermes.exe')],
    processPathFragments: mac ? appFragment('hermes') : ['\\hermes-agent\\apps\\desktop\\', '\\programs\\hermes\\hermes.exe'],
    monitorPaths: [
      mac ? appSupport('hermes', 'state.db') : envPath(process.env.LOCALAPPDATA, 'hermes', 'state.db'),
      mac ? appSupport('hermes', 'sessions') : envPath(process.env.LOCALAPPDATA, 'hermes', 'sessions'),
    ],
    monitorKind: 'sessions',
  },
  'cursor-cli': {
    commands: ['agent', 'cursor-agent'], executables: [],
    monitorPaths: [join(homedir(), '.cursor', 'hooks.json')], monitorKind: 'hooks',
  },
  'cursor-desktop': {
    commands: [], executables: app('Cursor', 'Cursor'), processPathFragments: appFragment('cursor'), installedProductNames: mac ? [] : ['cursor (user)'],
    monitorPaths: [join(homedir(), '.cursor', 'hooks.json')],
    monitorKind: 'hooks',
  },
  };
};

@Injectable()
export class PlatformScannerService implements OnModuleInit {
  private readonly logger = new Logger(PlatformScannerService.name);
  private snapshotValue: PlatformScanSnapshot = {
    scanScope: ['win32', 'darwin'].includes(process.platform) && !containerMarker() ? 'host' : 'unsupported',
    scanStatus: 'unavailable',
    scannedAt: null,
    device: deviceInfo(),
    platforms: emptyPlatforms(),
  };

  constructor(
    private readonly config: AppConfigService,
    @Optional() private readonly sources?: SessionSourcesService,
  ) {}

  private pending?: Promise<PlatformScanSnapshot>;

  onModuleInit(): void {
    // Discovery does not enable any watchers. Do not delay HTTP startup while
    // native commands finish. GET reads the last complete snapshot throughout.
    if (this.snapshotValue.scannedAt === null) void this.scan('startup');
  }

  snapshot(): PlatformScanSnapshot {
    return {
      ...this.snapshotValue,
      device: { ...this.snapshotValue.device },
      platforms: Object.fromEntries(Object.entries(this.snapshotValue.platforms).map(([key, state]) => [key, {
        ...state,
        detectionSignals: [...state.detectionSignals],
      }])),
    };
  }

  scan(mode: 'startup' | 'manual' = 'manual'): Promise<PlatformScanSnapshot> {
    this.pending ??= this.discover(mode).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async discover(mode: 'startup' | 'manual'): Promise<PlatformScanSnapshot> {
    const supportedHost = ['win32', 'darwin'].includes(process.platform) && !containerMarker();
    if (!supportedHost) {
      this.snapshotValue = {
        scanScope: 'unsupported',
        scanStatus: 'unavailable',
        scannedAt: new Date().toISOString(),
        device: deviceInfo(),
        platforms: emptyPlatforms(),
      };
      return this.snapshot();
    }
    try {
      const probes = createProbes(process.platform);
      const [inventory, directories] = await Promise.all([hostInventory(), cliDirectories()]);
      const macCodex = process.platform === 'darwin'
        ? await macCodexExecutables(inventory.runningPaths) : undefined;
      let degraded = inventory.degraded || !!macCodex?.degraded;
      const runningPaths = [...inventory.runningPaths].map(normalizePath);
      const next = emptyPlatforms();
      await Promise.all(Object.entries(probes).map(async ([key, probe]) => {
        try {
          const cli = key.endsWith('-cli');
          const [command, files, monitorConfigured] = await Promise.all([
            findCommand(probe.commands, directories),
            Promise.all(probe.executables.map(cli ? standaloneExecutable : executable)),
            this.monitorConfigured(key, probe, mode === 'manual' && !this.sources),
          ]);
          const paths = new Set(key === 'codex-desktop' ? macCodex?.paths : undefined);
          if (command) paths.add(command);
          probe.executables.forEach((file, index) => {
            if (files[index]) paths.add(normalizePath(file));
          });
          const fragments = probe.processPathFragments?.map(normalizePath);
          const running = runningPaths.some(path => paths.has(path) || fragments?.some(fragment => path.includes(fragment)));
          const cliAvailable = cli && paths.size > 0;
          const installed = !cli && (paths.size > 0
            || !!probe.appxPackageNames?.some(name => inventory.packages.has(name))
            || !!probe.installedProductNames?.some(name => inventory.products.has(name)));
          next[key] = {
            detected: installed || cliAvailable || running,
            cliAvailable,
            running,
            monitorConfigured,
            detectionSignals: [
              ...(cliAvailable ? ['cli'] : []),
              ...(installed ? ['installed'] : []),
              ...(running ? ['running'] : []),
              ...(monitorConfigured ? [probe.monitorKind] : []),
            ],
          };
        } catch {
          this.logger.warn(`Platform probe failed for ${key}`);
          degraded = true;
        }
      }));
      this.snapshotValue = {
        scanScope: 'host',
        scanStatus: degraded ? 'degraded' : 'reliable',
        scannedAt: new Date().toISOString(),
        device: deviceInfo(),
        platforms: next,
      };
      return this.snapshot();
    } catch (error) {
      this.logger.warn(`Platform scan unavailable: ${error instanceof Error ? error.message : String(error)}`);
      this.snapshotValue = {
        scanScope: 'host',
        scanStatus: 'unavailable',
        scannedAt: new Date().toISOString(),
        device: deviceInfo(),
        platforms: emptyPlatforms(),
      };
      return this.snapshot();
    }
  }

  private async monitorConfigured(key: string, probe: Probe, inspectLegacyFiles = !this.sources): Promise<boolean> {
    // Live session-source switches are projected by ExtensionsService. Never
    // cache their value here: a switch can change without a host rescan.
    // Only a manual scan without a registry uses the old file-based fallback.
    if (!inspectLegacyFiles && ['codex-desktop', 'claude-desktop', 'qoder-cli'].includes(key)) return false;
    if (key === 'codex-desktop') return this.hasSessionFile(this.config.codexSessionsPath);
    if (key === 'claude-cli') {
      return somePath(probe.monitorPaths, (path) => this.jsonHooksConfigured(path, 'claude_event_adapter.py', ['Stop', 'StopFailure', 'PostToolUseFailure']));
    }
    if (key === 'claude-desktop') {
      return this.hasClaudeDesktopTranscript(this.config.claudeDesktopTranscriptsPath);
    }
    if (key === 'qoder-cli') {
      return Boolean(this.config.qoderSessionsPath) && existsSync(this.config.qoderSessionsPath);
    }
    if (key === 'qoder-desktop' || key === 'qoder-quest') {
      if (this.sources && !this.sources.legacyAutoStart
        && !(this.config.qoderAutoStart && process.env.AIMONITOR_QODER_LOGS_PATH?.trim())) return false;
      return Boolean(this.config.qoderSessionsPath)
        && existsSync(this.config.qoderSessionsPath)
        && Boolean(this.config.qoderLogsPath)
        && existsSync(this.config.qoderLogsPath);
    }
    if (key === 'cursor-cli' || key === 'cursor-desktop') {
      const runtime = key === 'cursor-cli' ? 'cli' : 'desktop';
      return somePath(probe.monitorPaths, (path) => this.jsonHooksConfigured(
        path,
        'cursor_event_adapter.py',
        ['stop', 'postToolUseFailure'],
        `--runtime ${runtime}`,
      ));
    }
    if (key === 'hermes-cli') {
      return somePath(probe.monitorPaths, (path) => this.hermesHooksConfigured(path));
    }
    if (key === 'hermes-desktop') {
      if (this.sources && !this.sources.legacyAutoStart && ![
        process.env.AIMONITOR_HERMES_STATE_PATH, process.env.AIMONITOR_HERMES_SESSIONS_PATH,
        process.env.AIMONITOR_HERMES_DESKTOP_LOG_PATH,
      ].some(path => path?.trim())) return false;
      return Boolean(this.config.hermesStatePath)
        && existsSync(this.config.hermesStatePath)
        && Boolean(this.config.hermesSessionsPath)
        && existsSync(this.config.hermesSessionsPath);
    }
    if (key === 'codex-cli') {
      return somePath(probe.monitorPaths, (path) => this.textConfigContains(path, 'codex_notify_multiplexer.py'));
    }
    return false;
  }

  private async textConfigContains(path: string, marker: string): Promise<boolean> {
    try {
      return (await readConfig(path)).includes(marker);
    } catch {
      return false;
    }
  }

  private async jsonHooksConfigured(
    path: string,
    adapterName: string,
    events: string[],
    requiredCommandFragment = '',
    forbiddenCommandFragment = '',
  ): Promise<boolean> {
    try {
      const document = JSON.parse(await readConfig(path)) as Record<string, unknown>;
      const hooks = document.hooks;
      if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false;
      const adapterPath = join(this.config.projectRoot, 'scripts', 'hooks', adapterName);
      if (!existsSync(adapterPath)) return false;
      const required = requiredCommandFragment.toLowerCase().replace(/\s+/g, ' ').trim();
      const forbidden = forbiddenCommandFragment.toLowerCase().replace(/\s+/g, ' ').trim();
      const commandConfigured = (value: unknown): boolean => {
        if (typeof value !== 'string') return false;
        const command = value.toLowerCase().replace(/\s+/g, ' ').trim();
        return command.includes(adapterName.toLowerCase())
          && (!required || command.includes(required))
          && (!forbidden || !command.includes(forbidden));
      };
      return events.every((event) => {
        const entries = (hooks as Record<string, unknown>)[event];
        if (!Array.isArray(entries)) return false;
        return entries.some((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
          const direct = entry as Record<string, unknown>;
          if (direct.type === 'command' && commandConfigured(direct.command)) return true;
          const nested = (entry as Record<string, unknown>).hooks;
          if (!Array.isArray(nested)) return false;
          return nested.some((hook) => {
            if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return false;
            const candidate = hook as Record<string, unknown>;
            return candidate.type === 'command' && commandConfigured(candidate.command);
          });
        });
      });
    } catch {
      return false;
    }
  }

  private async hermesHooksConfigured(path: string): Promise<boolean> {
    try {
      const source = await readConfig(path);
      const document = parseYaml(source) as Record<string, unknown>;
      const hooks = document && typeof document === 'object' && !Array.isArray(document)
        ? document.hooks
        : undefined;
      if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false;
      const adapterPath = join(this.config.projectRoot, 'scripts', 'hooks', 'hermes_event_adapter.py');
      const configured = ['on_session_end', 'api_request_error'].every((event) => {
        const entries = (hooks as Record<string, unknown>)[event];
        return Array.isArray(entries) && entries.some((entry) => {
          const command = entry && typeof entry === 'object' && !Array.isArray(entry)
            ? (entry as Record<string, unknown>).command
            : undefined;
          if (typeof command !== 'string') return false;
          const normalized = command.toLowerCase().replace(/\s+/g, ' ');
          return normalized.includes('hermes_event_adapter.py')
            && normalized.includes('--runtime cli')
            && existsSync(adapterPath);
        });
      });
      if (!configured) return false;
      if (document.hooks_auto_accept === true) return true;
      return somePath([
        join(homedir(), '.hermes', 'shell-hooks-allowlist.json'),
        envPath(process.env.LOCALAPPDATA, 'hermes', 'shell-hooks-allowlist.json'),
      ], async (allowlistPath) => {
        try {
          const allowlist = await readConfig(allowlistPath);
          return allowlist.includes('hermes_event_adapter.py')
            && allowlist.includes('on_session_end')
            && allowlist.includes('api_request_error');
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  }

  private hasSessionFile(root: string): boolean {
    return this.findFile(root, (name) => name.toLowerCase().endsWith('.jsonl'));
  }

  private hasClaudeDesktopTranscript(root: string, depth = 5): boolean {
    if (!root || depth < 0 || !existsSync(root)) return false;
    try {
      if (statSync(root).isFile()) {
        return root.toLowerCase().endsWith('.jsonl') && this.transcriptHasDesktopEntrypoint(root);
      }
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        const path = join(root, entry.name);
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')
          && this.transcriptHasDesktopEntrypoint(path)) return true;
        if (entry.isDirectory() && this.hasClaudeDesktopTranscript(path, depth - 1)) return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private transcriptHasDesktopEntrypoint(path: string): boolean {
    try {
      return hasClaudeDesktopEntrypoint(readFileSync(path, 'utf8'));
    } catch {
      return false;
    }
  }

  private findFile(root: string, predicate: (name: string) => boolean, depth = 5): boolean {
    if (!root || depth < 0 || !existsSync(root)) return false;
    try {
      if (statSync(root).isFile()) return predicate(root.split(/[\\/]/).pop() || '');
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        const path = join(root, entry.name);
        if (entry.isFile() && predicate(entry.name)) return true;
        if (entry.isDirectory() && this.findFile(path, predicate, depth - 1)) return true;
      }
    } catch {
      return false;
    }
    return false;
  }
}
