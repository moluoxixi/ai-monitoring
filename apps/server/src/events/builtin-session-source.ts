import { extname, relative } from 'node:path';
import type { SessionSourcesService } from '../session-sources/session-sources.service';
import type { BuiltinPreset, SessionSource, SourceStatus } from '../session-sources/session-source.types';
import { matchesCompletion, matchesFile } from '../session-sources/session-rule';
import { withinRoot } from '../session-sources/safe-file';
import type { SessionRecord } from './session-record';

/** A name or notification-only edit should not lose a partial line or reset a cursor. */
const readerKey = (source?: SessionSource): string => JSON.stringify([
  source?.enabled, source?.rule.root, source?.rule.pattern, source?.rule.completion, source?.rule.where,
]);

export class BuiltinSessionSource {
  private source?: SessionSource;
  private unsubscribe?: () => void;
  generation = 0;

  constructor(
    private readonly id: BuiltinPreset,
    private readonly defaultRoot: string,
    private readonly sources?: SessionSourcesService,
  ) {
    this.source = sources?.get(id);
  }

  get root(): string { return this.source?.rule.root || this.defaultRoot; }
  get enabled(): boolean { return this.source?.enabled ?? !this.sources; }
  get notify(): boolean { return this.source?.notify ?? true; }
  get baselineAt(): number | undefined { return this.source?.baselineAt; }
  get recursive(): boolean { return this.source?.rule.pattern.startsWith('**/') ?? true; }

  bind(reload: (changed: boolean) => void): void {
    this.unsubscribe = this.sources?.subscribe(() => {
      const next = this.sources?.get(this.id);
      const changed = readerKey(this.source) !== readerKey(next);
      this.source = next;
      if (!changed) return;
      this.generation++;
      reload(true);
    });
    reload(false);
  }

  destroy(): void {
    this.unsubscribe?.();
    this.generation++;
  }

  accepts(path: string): boolean {
    if (!this.enabled || !withinRoot(this.root, path) || this.sources?.isCodexArchiveFile(path)) return false;
    return this.source
      ? matchesFile(this.source.rule, relative(this.root, path).replace(/\\/g, '/'))
      : extname(path).toLowerCase() === '.jsonl';
  }

  matches(row: SessionRecord): boolean {
    return !this.source || matchesCompletion(this.source.rule, row);
  }

  report(status: SourceStatus): void {
    this.sources?.report(this.id, status);
  }
}
