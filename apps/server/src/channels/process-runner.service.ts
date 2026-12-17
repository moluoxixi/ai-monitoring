import { Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { childEnvironment } from '../config/child-environment';

const execFileAsync = promisify(execFile);

export class ProcessExecutionError extends Error {
  constructor(message: string, readonly interrupted = false) {
    super(message);
  }
}

@Injectable()
export class ProcessRunnerService {
  async run(
    executable: string,
    args: string[],
    options: { timeoutMs: number; cwd?: string; env?: NodeJS.ProcessEnv; redact?: string[] },
  ): Promise<string> {
    try {
      const result = await execFileAsync(executable, args, {
        cwd: options.cwd,
        env: options.env ?? childEnvironment(),
        timeout: options.timeoutMs,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
      });
      return result.stdout.trim();
    } catch (error) {
      const failure = error as {
        stderr?: string; stdout?: string; message?: string; code?: string | number; killed?: boolean; signal?: string;
      };
      let detail = (failure.stderr || failure.stdout || failure.message || 'command failed').trim();
      const env = options.env ?? process.env;
      // Redact before truncating or the boundary could expose part of a secret.
      for (const value of [
        env.OPENCLAW_GATEWAY_TOKEN, env.OPENCLAW_GATEWAY_PASSWORD, env.AIMONITOR_REPLY_TOKEN,
        env.AIMONITOR_INGEST_TOKEN, ...(options.redact || []),
      ]) {
        if (value) detail = detail.split(value).join('<redacted>');
      }
      // execFile may provide only a signal or a partial response when the
      // remote action has already completed. Do not infer a rejection from it.
      const interrupted = Boolean(failure.killed || failure.signal
        || failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || failure.code === 'ETIMEDOUT');
      throw new ProcessExecutionError(detail.slice(-800) || 'command failed', interrupted);
    }
  }
}
