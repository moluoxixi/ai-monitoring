import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

const title = 'AI Monitor · 选择允许读取的会话目录';
const windowsDialog = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$picker = [System.Windows.Forms.FolderBrowserDialog]::new()
try {
  $picker.Description = '${title}'
  $picker.ShowNewFolderButton = $false
  if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::WriteLine($picker.SelectedPath)
  }
} finally {
  $picker.Dispose()
}`;
const macDialog = `
try
  return POSIX path of (choose folder with prompt "${title}")
on error number -128
  return ""
end try`;

// The desktop launcher opts in. No argument, path or script comes from the request.
function picker(): { file: string; args: string[] } | undefined {
  if (process.env.AIMONITOR_DESKTOP_PICKER !== '1') return;
  if (process.platform === 'darwin') return { file: '/usr/bin/osascript', args: ['-e', macDialog] };
  if (process.platform === 'win32') {
    return {
      file: win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', windowsDialog],
    };
  }
  if (process.platform !== 'linux' || !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) return;
  if (existsSync('/usr/bin/zenity')) {
    return { file: '/usr/bin/zenity', args: ['--file-selection', '--directory', '--title', title] };
  }
  if (existsSync('/usr/bin/kdialog')) {
    return { file: '/usr/bin/kdialog', args: ['--title', title, '--getexistingdirectory'] };
  }
}

export const canPickDirectory = (): boolean => !!picker();

let picking = false;

export async function pickDirectory(): Promise<string | null> {
  const command = picker();
  if (!command) throw new ForbiddenException('当前环境不支持本机目录选择。');
  if (picking) throw new ConflictException('已有目录选择窗口打开，请先完成选择。');

  picking = true;
  try {
    const output = await new Promise<string>((resolve, reject) => {
      execFile(command.file, command.args, {
        encoding: 'utf8', shell: false, windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024,
      }, (error, stdout) => {
        if (!error) resolve(stdout);
        else if (process.platform === 'linux' && error.code === 1 && !error.killed) resolve('');
        else reject(error);
      });
    });
    const path = output.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
    if (/[\r\n\0]/.test(path)) throw new Error('Invalid picker output');
    return path || null;
  } catch {
    // OS errors can include script text, paths and other host-specific details.
    throw new ServiceUnavailableException('目录选择失败或超时，请重试。');
  } finally {
    picking = false;
  }
}
