import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export const withinRoot = (root: string, path: string): boolean => {
  const child = relative(root, path);
  return child !== '' && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
};

// Roots from the directory grant are canonical. Reject redirects at every level,
// including replacing an approved directory with a symlink after registration.
export const canonicalSessionPath = (root: string, path: string, canonical: string): boolean => {
  // macOS returns /var/folders for TMPDIR but stores those files under
  // /private/var/folders. Allow only the system alias above the selected root.
  const absolute = resolve(path);
  const macAlias = process.platform === 'darwin' && /^\/(var|tmp)\//.test(root)
    && canonical === '/private' + absolute;
  return macAlias || !relative(absolute, canonical);
};

const checkPath = (root: string, path: string, canonical: string, stats: Stats): void => {
  if (!withinRoot(root, path) || !canonicalSessionPath(root, path, canonical) || !stats.isFile()) {
    throw new Error('会话路径越界或不是普通文件');
  }
};

const checkIdentity = (expected: Stats, actual: Stats): void => {
  if (!actual.isFile() || expected.dev !== actual.dev || expected.ino !== actual.ino) {
    throw new Error('会话文件已替换');
  }
};

export const verifySessionFile = async (root: string, path: string, file: FileHandle): Promise<Stats> => {
  const [canonical, entry, opened] = await Promise.all([realpath(path), lstat(path), file.stat()]);
  checkPath(root, path, canonical, entry);
  checkIdentity(entry, opened);
  return opened;
};

export const openSessionFile = async (root: string, path: string): Promise<FileHandle> => {
  const [canonical, entry] = await Promise.all([realpath(path), lstat(path)]);
  checkPath(root, path, canonical, entry);
  const file = await open(path, flags);
  try {
    checkIdentity(entry, await file.stat());
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
};

export const readSessionFileSync = (root: string, path: string, maxSize = Infinity): Buffer => {
  const entry = lstatSync(path);
  checkPath(root, path, realpathSync.native(path), entry);
  const fd = openSync(path, flags);
  try {
    const opened = fstatSync(fd);
    checkIdentity(entry, opened);
    if (opened.size > maxSize) throw new RangeError();
    const bytes = readFileSync(fd);
    const current = lstatSync(path);
    checkPath(root, path, realpathSync.native(path), current);
    checkIdentity(entry, current);
    return bytes;
  } finally {
    closeSync(fd);
  }
};
