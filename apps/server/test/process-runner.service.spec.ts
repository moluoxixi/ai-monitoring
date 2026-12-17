import { expect, it } from 'vitest';
import { ProcessExecutionError, ProcessRunnerService } from '../src/channels/process-runner.service';
import { childEnvironment } from '../src/config/child-environment';

it('keeps gateway and relay secrets out of unrelated child processes', () => {
  const parent = {
    PATH: 'example', OpenClaw_Gateway_Token: 'test', OPENCLAW_GATEWAY_PASSWORD: 'test',
    AIMONITOR_REPLY_TOKEN: 'test', AIMONITOR_INGEST_TOKEN: 'test', CODEX_HOME: 'test-home',
  };
  expect(childEnvironment(parent)).toEqual({ PATH: 'example', CODEX_HOME: 'test-home' });
  expect(parent.AIMONITOR_REPLY_TOKEN).toBe('test');
});

it('retains timeout information independently of the child error text', async () => {
  await expect(new ProcessRunnerService().run(process.execPath, [
    '-e', 'console.error("partial result"); setInterval(() => {}, 1000)',
  ], { timeoutMs: 300 })).rejects.toMatchObject({ interrupted: true });
});

it('redacts child credentials before trimming error output to the last 800 characters', async () => {
  const env = {
    OPENCLAW_GATEWAY_TOKEN: 'synthetic-value-at-truncation-boundary',
    OPENCLAW_GATEWAY_PASSWORD: 'synthetic-password',
    AIMONITOR_REPLY_TOKEN: 'synthetic-reply',
    AIMONITOR_INGEST_TOKEN: 'synthetic-ingest',
  };
  const command = 'console.error(process.env.OPENCLAW_GATEWAY_TOKEN, "x".repeat(718), '
    + 'process.env.OPENCLAW_GATEWAY_PASSWORD, process.env.AIMONITOR_REPLY_TOKEN, '
    + 'process.env.AIMONITOR_INGEST_TOKEN, "extra-value"); process.exitCode = 1;';
  const error = await new ProcessRunnerService().run(process.execPath, ['-e', command], {
    timeoutMs: 5000, env, redact: ['extra-value'],
  }).catch((failure: Error) => failure);
  expect(error).toBeInstanceOf(ProcessExecutionError);
  const message = (error as Error).message;
  expect(message).toContain('<redacted>');
  expect(message).not.toMatch(/synthetic|boundary|extra-value/);
});
