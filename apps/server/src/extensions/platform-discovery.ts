import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, win32 } from 'node:path';
import { recordValue } from '../utils/event-record';

export const normalizePath = (path: string): string => path.replace(/\\/g, '/').toLowerCase();

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout));
  });
}

// A single bounded query avoids starting PowerShell once per product or probe.
// Only executable paths and product identifiers are returned, never argv.
const windowsInventory = String.raw`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Get-Process | Where-Object { $_.ProcessName -match '^(Codex|Claude|Qoder|Cursor|Hermes)$' } | ForEach-Object {
  if ($_.Path) { "path:$($_.Path)" }
}
try {
  Get-AppxPackage -ErrorAction Stop | ForEach-Object { "package:$($_.Name)" }
} catch { 'degraded' }
$roots = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
Get-ItemProperty $roots -ErrorAction SilentlyContinue | ForEach-Object { "product:$($_.DisplayName)" }
`;

export async function hostInventory() {
  const runningPaths = new Set<string>();
  const packages = new Set<string>();
  const products = new Set<string>();
  let degraded = false;
  try {
    if (process.platform === 'darwin') {
      // comm excludes arguments. A space is part of a path, not a delimiter.
      const output = await run('/bin/ps', ['-axww', '-o', 'comm=']);
      for (const line of output.split(/\r?\n/)) {
        const path = line.trim();
        if (isAbsolute(path)) runningPaths.add(path);
      }
    } else {
      const powershell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const output = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsInventory]);
      for (const line of output.split(/\r?\n/)) {
        if (line.startsWith('path:')) runningPaths.add(line.slice(5));
        if (line.startsWith('package:')) packages.add(line.slice(8).trim().toLowerCase());
        if (line.startsWith('product:')) products.add(line.slice(8).trim().toLowerCase());
        if (line === 'degraded') degraded = true;
      }
    }
  } catch {
    degraded = true;
  }
  return { runningPaths, packages, products, degraded };
}

export async function executable(path: string): Promise<boolean> {
  if (!path) return false;
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const bundledCommand = (path: string): boolean =>
  /(\.app\/contents(?:\/|$)|\/windowsapps\/openai\.codex_)/.test(normalizePath(path));

// A link on PATH (or in a version manager) can point into a Desktop bundle.
// Require independent CLI evidence even when the user renamed the link.
export async function standaloneExecutable(path: string): Promise<boolean> {
  if (bundledCommand(path) || !await executable(path)) return false;
  const target = await realpath(path).catch(() => undefined);
  return !!target && !bundledCommand(target);
}

// A GUI-launched relay does not inherit the login shell's PATH. Check fixed
// install locations as well, without sourcing a profile or executing any CLI.
export async function cliDirectories(): Promise<string[]> {
  const home = homedir();
  const mac = process.platform === 'darwin';
  const directories = new Set((process.env.PATH ?? '').split(mac ? ':' : ';')
    .map(path => path.replace(/^"|"$/g, ''))
    .filter(path => isAbsolute(path) && !bundledCommand(path)));
  for (const suffix of ['.local/bin', 'bin', '.npm-global/bin', '.volta/bin', '.bun/bin', '.local/share/pnpm']) {
    directories.add(join(home, suffix));
  }
  if (mac) {
    directories.add('/opt/homebrew/bin');
    directories.add('/usr/local/bin');
    directories.add(join(home, 'Library/pnpm'));
    // fnm's default alias is stable across shells. Never traverse aliases,
    // multishells or inactive installations looking for additional commands.
    const fnmRoots = [
      process.env.FNM_DIR,
      process.env.XDG_DATA_HOME && join(process.env.XDG_DATA_HOME, 'fnm'),
      join(home, '.local/share/fnm'),
      join(home, 'Library/Application Support/fnm'),
    ];
    for (const root of fnmRoots) {
      if (root && isAbsolute(root)) directories.add(join(root, 'aliases/default/bin'));
    }
    const versions = join(process.env.NVM_DIR || join(home, '.nvm'), 'versions/node');
    const names = await readdir(versions).catch(() => []);
    for (const name of names.filter(name => /^v\d+\.\d+\.\d+$/.test(name)).slice(-20)) {
      directories.add(join(versions, name, 'bin'));
    }
  } else if (process.env.APPDATA) {
    directories.add(join(process.env.APPDATA, 'npm'));
  }
  return [...directories];
}

export async function findCommand(commands: string[], directories: string[]): Promise<string | undefined> {
  if (!commands.length) return;
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.com'] : [''];
  for (const directory of directories) {
    for (const command of commands) {
      for (const suffix of suffixes) {
        const path = join(directory, command + suffix);
        if (await standaloneExecutable(path)) return normalizePath(path);
      }
    }
  }
}

export async function macCodexExecutables(runningPaths: Set<string>) {
  const bundles = new Set<string>();
  for (const root of ['/Applications', join(homedir(), 'Applications')]) {
    bundles.add(join(root, 'Codex.app'));
    bundles.add(join(root, 'ChatGPT.app'));
    // Also check renamed copies such as “OpenAI Codex.app”. Only inspect
    // matching entries at the top level of these two application directories.
    const names = await readdir(root).catch(() => []);
    for (const name of names.filter(value => /(?:codex|chatgpt).*\.app$/i.test(value)).slice(0, 8)) {
      bundles.add(join(root, name));
    }
  }
  // A running bundle may have been moved or renamed by its owner.
  for (const path of runningPaths) {
    if (/\.app\/Contents\/MacOS\/(Codex|ChatGPT)$/i.test(path)) {
      bundles.add(normalize(dirname(dirname(dirname(path)))));
    }
  }
  let degraded = false;
  const paths = new Set<string>();
  for (const bundle of bundles) {
    const plist = join(bundle, 'Contents', 'Info.plist');
    try {
      if (!(await stat(plist)).isFile()) continue;
      // plutil reads both XML and binary property lists. Pass the path as
      // one argument even for app names or user directories with spaces.
      const info = recordValue(JSON.parse(await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', plist])));
      if (info.CFBundleIdentifier !== 'com.openai.codex') continue;
      const name = info.CFBundleExecutable;
      if (typeof name !== 'string' || !name || basename(name) !== name) continue;
      const path = join(bundle, 'Contents', 'MacOS', name);
      if (await executable(path)) paths.add(normalizePath(path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') degraded = true;
    }
  }
  return { paths, degraded };
}
