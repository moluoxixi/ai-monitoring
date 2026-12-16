import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canPickDirectory, pickDirectory } from '../src/session-sources/directory-picker';

type Complete = (error: { code?: number; killed?: boolean; message?: string } | null, stdout: string) => void;
const { launch, installed } = vi.hoisted(() => ({
  launch: vi.fn<(file: string, args: string[], options: object, done: Complete) => void>(),
  installed: vi.fn<(file: string) => boolean>(),
}));
vi.mock('node:child_process', () => ({ execFile: launch }));
vi.mock('node:fs', () => ({ existsSync: installed }));

const host = process.platform;
const platform = (value: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { value });
};

describe('desktop directory picker', () => {
  beforeEach(() => {
    platform('darwin');
    vi.stubEnv('AIMONITOR_DESKTOP_PICKER', '1');
  });
  afterEach(() => {
    platform(host);
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it('refuses to start a dialog without explicit desktop opt-in', async () => {
    vi.stubEnv('AIMONITOR_DESKTOP_PICKER', undefined);
    expect(canPickDirectory()).toBe(false);
    await expect(pickDirectory()).rejects.toThrow(ForbiddenException);
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([
    ['darwin', /\/usr\/bin\/osascript$/, 'choose folder', '/Users/测试/Session Files/', '\n'],
    ['win32', /WindowsPowerShell\\v1.0\\powershell.exe$/, 'FolderBrowserDialog', 'C:\\用户\\会话 记录', '\r\n'],
  ] as const)('handles Unicode paths and cancellation on %s', async (os, executable, dialog, path, ending) => {
    platform(os);
    launch.mockImplementationOnce((_, args, options, reply) => {
      expect(args.join(' ')).toContain(dialog);
      expect(options).toMatchObject({ shell: false, timeout: 120_000, windowsHide: true });
      reply(null, path + ending);
    });
    expect(canPickDirectory()).toBe(true);
    await expect(pickDirectory()).resolves.toBe(path);
    expect(launch.mock.calls[0]?.[0]).toMatch(executable);
    launch.mockImplementationOnce((_, __, ___, reply) => reply(null, ''));
    await expect(pickDirectory()).resolves.toBeNull();
  });

  it('requires a graphical session and an installed dialog on Linux', async () => {
    platform('linux');
    vi.stubEnv('DISPLAY', undefined);
    vi.stubEnv('WAYLAND_DISPLAY', undefined);
    installed.mockReturnValue(true);
    expect(canPickDirectory()).toBe(false);
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    installed.mockReturnValue(false);
    expect(canPickDirectory()).toBe(false);
    installed.mockImplementation(file => file === '/usr/bin/kdialog');
    launch.mockImplementationOnce((_, __, ___, reply) => reply({ code: 1 }, ''));
    await expect(pickDirectory()).resolves.toBeNull();
    expect(launch.mock.calls[0]?.[0]).toBe('/usr/bin/kdialog');
    installed.mockReturnValue(true);
    launch.mockImplementationOnce((_, __, ___, reply) => reply(null, '/tmp/logs\n'));
    await expect(pickDirectory()).resolves.toBe('/tmp/logs');
    expect(launch.mock.calls[1]?.[0]).toBe('/usr/bin/zenity');
  });

  it('rejects concurrent requests and releases the lock after a timeout', async () => {
    const first = pickDirectory();
    await expect(pickDirectory()).rejects.toThrow(ConflictException);
    expect(launch).toHaveBeenCalledTimes(1);
    launch.mock.calls[0]![3]({ killed: true, message: 'private path' }, '');
    await expect(first).rejects.toThrow('目录选择失败或超时，请重试。');
    launch.mockImplementationOnce((_, __, ___, reply) => reply(null, '/one\n/two\n'));
    await expect(pickDirectory()).rejects.toThrow(ServiceUnavailableException);
  });
});
