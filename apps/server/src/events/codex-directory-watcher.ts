import { EventEmitter } from 'node:events';
import { watch, type FSWatcher, type Stats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { canonicalSessionPath } from '../session-sources/safe-file';

const vanished = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code || '');
const identity = (entry: Stats) => [entry.dev, entry.ino, entry.birthtimeMs].join(':');

// Watching a date directory once avoids re-enumerating every sibling on each
// append. Register before listing so that files created during startup are seen.
export class CodexDirectoryWatcher extends EventEmitter {
  private readonly handles = new Map<string, { handle: FSWatcher; id: string }>();
  private readonly enumerating = new Set<string>();
  private closed = false;

  constructor(private readonly root: string, private readonly recursive: boolean,
    private readonly accepts: (path: string) => boolean) {
    super();
    void this.directory(root, true).then(() => {
      if (!this.closed) this.emit('ready');
    });
  }

  private forget(path: string): void {
    if (!this.handles.has(path)) return;
    for (const [name, { handle }] of this.handles) {
      if (name !== path && !name.startsWith(path + sep)) continue;
      handle.close();
      this.handles.delete(name);
    }
    this.emit('unlinkDir', path);
  }

  private fail(error: unknown): void {
    if (!this.closed && !vanished(error)) this.emit('error', error);
  }

  // Reattach after a root is replaced or after a missed directory creation.
  reconcile(path: string): void {
    if (path === this.root || !this.handles.has(path)) void this.directory(path, false);
  }

  private async directory(path: string, initial: boolean, rescan = false): Promise<void> {
    if (this.closed || this.enumerating.has(path)) return;
    this.enumerating.add(path);
    try {
      const [entry, canonical] = await Promise.all([lstat(path), realpath(path)]);
      if (this.closed) return;
      if (!entry.isDirectory() || !canonicalSessionPath(this.root, path, canonical)) return this.forget(path);
      const id = identity(entry);
      const current = this.handles.get(path);
      if (current && current.id !== id) this.forget(path);
      else if (current && !rescan) return;
      if (!this.handles.has(path)) {
        const handle = watch(path, (event, name) => {
          if (this.closed || this.handles.get(path)?.handle !== handle) return;
          if (!name || basename(name) !== name) {
            void this.directory(path, false, true);
          } else if (name !== '.' && name !== '..') {
            const child = join(path, name);
            if (event === 'rename') void this.renamed(child);
            else if (this.accepts(child)) this.emit('change', child);
          }
        });
        handle.on('error', error => this.fail(error));
        this.handles.set(path, { handle, id });
      }
      const entries = await readdir(path, { withFileTypes: true });
      // Limit outstanding stats so the live tailer gets a turn on the libuv pool.
      for (let i = 0; i < entries.length; i += 32) {
        if (this.closed || this.handles.get(path)?.id !== id) return;
        const batch: Promise<void>[] = [];
        for (const entry of entries.slice(i, i + 32)) {
          const child = join(path, entry.name);
          if (entry.isDirectory() && this.recursive) await this.directory(child, initial);
          else if (entry.isFile() && this.accepts(child)) {
            if (initial) batch.push(this.initialFile(child));
            else this.emit('change', child);
          }
        }
        await Promise.all(batch);
      }
    } catch (error) {
      if (vanished(error)) this.forget(path);
      else this.fail(error);
    } finally {
      this.enumerating.delete(path);
    }
  }

  private async initialFile(path: string): Promise<void> {
    try {
      const stats = await lstat(path);
      if (!this.closed && stats.isFile()) this.emit('add', path, stats);
    } catch (error) { this.fail(error); }
  }

  private async renamed(path: string): Promise<void> {
    try {
      const entry = await lstat(path);
      if (this.closed) return;
      if (entry.isDirectory() && this.recursive) await this.directory(path, false);
      else if (entry.isFile() && this.accepts(path)) this.emit('change', path);
      else this.forget(path);
    } catch (error) {
      if (this.closed) return;
      if (!vanished(error)) return this.fail(error);
      this.forget(path);
      if (this.accepts(path)) this.emit('unlink', path);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const { handle } of this.handles.values()) handle.close();
    this.handles.clear();
    this.removeAllListeners();
  }
}
