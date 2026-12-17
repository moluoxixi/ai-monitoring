import { Injectable, NotFoundException, OnModuleDestroy, Optional } from '@nestjs/common';
import { SessionSourcesService } from '../session-sources/session-sources.service';
import type { ExtensionDefinition, ExtensionRuntimeState } from './extension.types';
import type { PlatformScanSnapshot } from './platform-scanner.service';
import type { UserSettingsSnapshot } from '../settings/user-settings.types';

const EXTENSIONS: ExtensionDefinition[] = [
  {
    key: 'codex-cli', product: 'Codex', runtime: 'cli',
    label: 'Codex CLI',
    adapter: {
      id: 'codex-monitor',
      active: true,
      capabilities: { completed: true, failed: true, interrupted: true, toolFailed: true, tracing: true },
    },
  },
  {
    key: 'codex-desktop', product: 'Codex', runtime: 'desktop',
    label: 'Codex Desktop',
    adapter: {
      id: 'codex-desktop-session',
      active: true,
      capabilities: { completed: true, failed: true, interrupted: true, toolFailed: false, tracing: false },
    },
  },
  {
    key: 'claude-cli', product: 'Claude', runtime: 'cli',
    label: 'Claude CLI',
    adapter: {
      id: 'claude-hooks',
      active: true,
      capabilities: { completed: true, failed: true, interrupted: false, toolFailed: true, tracing: true },
    },
  },
  {
    key: 'claude-desktop', product: 'Claude', runtime: 'desktop',
    label: 'Claude Desktop',
    adapter: {
      id: 'claude-desktop-session',
      active: true,
      capabilities: { completed: true, failed: true, interrupted: true, toolFailed: false, tracing: false },
    },
  },
  {
    key: 'qoder-cli', product: 'Qoder', runtime: 'cli',
    label: 'Qoder CLI',
    adapter: {
      id: 'qoder-session',
      active: true,
      capabilities: { completed: true, failed: false, interrupted: false, toolFailed: false, tracing: false },
    },
  },
  {
    key: 'qoder-desktop', product: 'Qoder', runtime: 'desktop',
    label: 'Qoder Desktop',
    adapter: {
      id: 'qoder-desktop-session',
      active: true,
      capabilities: { completed: true, failed: false, interrupted: false, toolFailed: false, tracing: false },
    },
  },
  {
    key: 'qoder-quest', product: 'Qoder', runtime: 'quest',
    label: 'Qoder Quest',
    adapter: {
      id: 'qoder-quest-session',
      active: true,
      capabilities: { completed: true, failed: false, interrupted: false, toolFailed: false, tracing: false },
    },
  },
  {
    key: 'hermes-cli', product: 'Hermes', runtime: 'cli',
    label: 'Hermes CLI',
    adapter: {
      id: 'hermes-hooks',
      active: true,
      capabilities: { completed: true, failed: true, interrupted: false, toolFailed: true, tracing: false },
    },
  },
  {
    key: 'hermes-desktop', product: 'Hermes', runtime: 'desktop',
    label: 'Hermes Desktop',
    adapter: {
      id: 'hermes-desktop-state-watcher',
      active: true,
      capabilities: { completed: true, failed: true, interrupted: true, toolFailed: true, tracing: false },
    },
  },
  {
    key: 'cursor-cli', product: 'Cursor', runtime: 'cli',
    label: 'Cursor CLI',
    adapter: {
      id: 'cursor-cli-hooks',
      active: true,
      capabilities: { completed: true, failed: false, interrupted: false, toolFailed: true, tracing: false },
    },
  },
  {
    key: 'cursor-desktop', product: 'Cursor', runtime: 'desktop',
    label: 'Cursor Desktop',
    adapter: {
      id: 'cursor-hooks',
      active: true,
      capabilities: { completed: true, failed: false, interrupted: false, toolFailed: true, tracing: false },
    },
  },
];

const normalizeName = (value: string): string => value.trim().toLowerCase().replace(/[\s_]+/g, '-');

export const isCustomClient = (key: string): boolean => normalizeName(key).startsWith('custom-');

const customDefinition = (key: string, name: string, active: boolean): ExtensionDefinition => ({
  key, product: name, label: name, runtime: 'custom',
  adapter: {
    id: 'custom-session', active,
    capabilities: { completed: true, failed: false, interrupted: false, toolFailed: false, tracing: false },
  },
});

const LEGACY_KEY_MIGRATION: Record<string, string> = {
  codex: 'codex-cli',
  'codex-notify': 'codex-cli',
  'codex-app-server': 'codex-cli',
  'codex-session': 'codex-desktop',
  claude: 'claude-cli',
  'claude-code': 'claude-cli',
  qoder: 'qoder-cli',
  'hermes-agent': 'hermes-cli',
  hermes: 'hermes-cli',
  cursor: 'cursor-desktop',
  'cursor-editor': 'cursor-desktop',
};

@Injectable()
export class ExtensionsService implements OnModuleDestroy {
  private readonly extensions = new Map(EXTENSIONS.map((extension) => [extension.key, extension]));
  private readonly notifications = new Set<string>();
  private readonly sessionClients = new Set<string>();
  private readonly unsubscribe?: () => void;

  constructor(@Optional() private readonly sources?: SessionSourcesService) {
    if (!sources) return;
    // SQLite calls resolve() while reading rows. Rebuild only on a configuration
    // change, keeping lookup independent of the number of registered sources.
    const refresh = () => {
      this.notifications.clear();
      this.sessionClients.clear();
      for (const [key, extension] of this.extensions) {
        if (extension.runtime === 'custom') this.extensions.delete(key);
      }
      for (const { id, name } of sources.retired()) {
        if (isCustomClient(id)) this.extensions.set(id, customDefinition(id, name, false));
      }
      for (const { id, rule, enabled, notify } of sources.list()) {
        if (rule.preset !== 'custom') {
          if (enabled && rule.preset === 'codex') {
            this.sessionClients.add('codex-cli');
            this.sessionClients.add('codex-desktop');
          } else if (enabled) this.sessionClients.add(rule.preset);
          continue;
        }
        if (!isCustomClient(id)) continue;
        this.extensions.set(id, customDefinition(id, rule.name, enabled));
        if (enabled && notify) this.notifications.add(id);
      }
    };
    refresh();
    this.unsubscribe = sources.subscribe(refresh);
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  customNotificationsEnabled(client: string): boolean {
    return this.notifications.has(client);
  }

  definitions(): ExtensionDefinition[] {
    return Array.from(this.extensions.values(), (extension) => this.copy(extension));
  }

  sessionSources() {
    // The dashboard only needs the watchers' in-memory counters. Keep local
    // paths, rules and diagnostics behind the session source API.
    return this.sources?.catalog().sources.map(({ id, enabled, files, baselineAt }) => ({
      id, enabled, files, baselineAt,
    })) ?? [];
  }

  cards(states: Record<string, ExtensionRuntimeState>): Array<ExtensionDefinition & ExtensionRuntimeState> {
    return this.definitions().map((extension) => {
      const key = extension.key;
      const state = states[key];
      const configured = extension.runtime === 'custom' ? extension.adapter.active : this.sessionClients.has(key);
      const signals = new Set(state?.detectionSignals);
      if (configured) signals.add('sessions');
      return {
        ...extension,
        detected: state?.detected ?? false,
        cliAvailable: state?.cliAvailable ?? false,
        running: state?.running ?? false,
        monitorConfigured: state?.monitorConfigured || configured,
        detectionSignals: [...signals],
      };
    });
  }

  configurableKeys(
    snapshot?: PlatformScanSnapshot,
    settings?: UserSettingsSnapshot,
    counts?: ReadonlyMap<string, number>,
  ): string[] {
    const supported = [...this.extensions.keys()];
    const pending = snapshot?.scanScope === 'host' && snapshot.scannedAt === null;
    if (!snapshot || (snapshot.scanStatus === 'unavailable' && !pending)) return supported;
    // Configuration, history and an explicit selection survive a missed probe.
    // None of them is evidence that the application is installed.
    const selected = new Set(settings?.hasVisiblePreference ? settings.visibleExtensions : []);
    return supported.filter((key) => snapshot.platforms[key]?.detected
      || snapshot.platforms[key]?.monitorConfigured || this.sessionClients.has(key)
      || settings?.monitorVerification?.[key]?.monitorVerified || (counts?.get(key) ?? 0) > 0 || selected.has(key)
      || this.extensions.get(key)?.runtime === 'custom');
  }

  effectiveVisibleKeys(
    snapshot: PlatformScanSnapshot | undefined,
    settings: UserSettingsSnapshot,
    // Before the first scan completes, event ingestion must continue to
    // honor saved preferences without muting a client still being probed.
    configurable = this.configurableKeys(snapshot?.scannedAt === null ? undefined : snapshot, settings),
  ): string[] {
    if (!settings.hasVisiblePreference) return configurable;
    const allowed = new Set(configurable);
    return settings.visibleExtensions.filter((key) => allowed.has(key));
  }

  get(key: string): ExtensionDefinition {
    const extension = this.extensions.get(normalizeName(key));
    if (!extension) throw new NotFoundException('unsupported AI extension');
    return this.copy(extension);
  }

  resolve(value: string | null | undefined, runtime?: string | null): string {
    const normalized = normalizeName(value || '');
    const requestedRuntime = normalizeName(runtime || '');
    const extension = this.extensions.get(normalized);
    if (!extension) return 'other';
    return requestedRuntime && requestedRuntime !== extension.runtime ? 'other' : extension.key;
  }

  migrateLegacyKey(value: string | null | undefined): string | null {
    const normalized = normalizeName(value || '');
    return this.extensions.has(normalized) ? normalized : LEGACY_KEY_MIGRATION[normalized] || null;
  }

  legacyMigration(value: string | null | undefined): string | null {
    const normalized = normalizeName(value || '');
    return LEGACY_KEY_MIGRATION[normalized] || null;
  }

  legacyMigrations(): Array<readonly [string, string]> {
    return Object.entries(LEGACY_KEY_MIGRATION);
  }

  private copy(extension: ExtensionDefinition): ExtensionDefinition {
    return {
      ...extension,
      adapter: {
        ...extension.adapter,
        capabilities: { ...extension.adapter.capabilities },
      },
    };
  }
}
