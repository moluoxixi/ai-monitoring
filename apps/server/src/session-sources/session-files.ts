import { lstatSync, readdirSync, realpathSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { canonicalSessionPath } from './safe-file';

// Only a directory absent at binding needs this fallback. Where a file
// could be enumerated at binding, its byte boundary takes precedence.
export function createdSinceBinding(stats: Stats, boundAt: number): boolean {
  return stats.birthtimeMs >= boundAt && stats.mtimeMs >= boundAt && stats.ctimeMs >= boundAt;
}

// Positions are bytes, including the newline. A split UTF-8 code point or
// record remains unconsumed until the terminating newline arrives.
export function* sessionLines(bytes: Buffer, start: number) {
  let offset = start;
  for (let nl = bytes.indexOf(10, offset); nl !== -1; nl = bytes.indexOf(10, offset)) {
    const line = bytes.toString('utf8', offset, nl > offset && bytes[nl - 1] === 13 ? nl - 1 : nl);
    offset = nl + 1;
    yield { line, end: offset };
  }
}

// Capture the byte boundary before Chokidar's asynchronous first "add". A file
// disappearing during discovery must not turn its siblings into live input.
export function visitSessionFiles<T>(
  root: string, recursive: boolean, select: (path: string) => T,
  onFile: (path: string, stats: Stats, match: NonNullable<T>) => void, onError: () => void,
): void {
  function report(error: unknown): void {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') onError();
  }
  function visit(dir: string): void {
    let entries;
    try {
      if (!canonicalSessionPath(root, dir, realpathSync.native(dir))) return;
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      report(error);
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && recursive) visit(path);
      if (!entry.isFile()) continue;
      const match = select(path);
      if (!match) continue;
      let stats: Stats;
      try { stats = lstatSync(path); }
      catch (error) { report(error); continue; }
      if (stats.isFile()) onFile(path, stats, match);
    }
  }
  visit(root);
}
