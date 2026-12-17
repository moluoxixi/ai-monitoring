import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { DeliveryOutcomeUnknownError } from './channel-provider';

const WECOM_TEXT_BYTES = 2048;
const MAX_RECEIPT_BYTES = 8192;

export function* wecomParts(message: string): Generator<string> {
  // WeCom limits text by UTF-8 bytes. Preserve every code point and never
  // insert additional titles, part numbers or whitespace.
  let part = '';
  let bytes = 0;
  for (const character of message) {
    const size = Buffer.byteLength(character);
    if (bytes + size > WECOM_TEXT_BYTES) {
      yield part;
      part = '';
      bytes = 0;
    }
    part += character;
    bytes += size;
  }
  if (part) yield part;
}

async function wecomReceipt(response: IncomingMessage): Promise<void> {
  let code: unknown;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > MAX_RECEIPT_BYTES) break;
      chunks.push(chunk);
    }
    if (size <= MAX_RECEIPT_BYTES) code = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.errcode;
  } catch {
    // The body may echo credentials. Never include it or the parse error.
  }
  if (!Number.isSafeInteger(code)) {
    throw new DeliveryOutcomeUnknownError('企业微信机器人未返回有效回执，已停止自动重试');
  }
  if (code !== 0) throw new Error(`企业微信机器人拒绝了通知，错误码 ${code}`);
}

export async function sendWebhook(
  url: string,
  message: string,
  options: { wecom: true } | { wecom: false; method: string; bearerToken?: string },
): Promise<void> {
  const body = JSON.stringify(options.wecom
    ? { msgtype: 'text', text: { content: message } }
    : { version: '1.0', title: '', message_type: 'info', body: message });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
  };
  if (!options.wecom && options.bearerToken) headers.Authorization = `Bearer ${options.bearerToken}`;

  // Node's native client never follows redirects and supports a JSON request
  // body even for legacy GET bindings. Keep notifications out of the URL.
  let sent = false;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = url.startsWith('https:') ? httpsRequest : httpRequest;
    const client = request(url, {
      method: options.wecom ? 'POST' : options.method,
      headers,
      signal: AbortSignal.timeout(15_000),
    }, resolve);
    client.on('error', reject);
    client.on('finish', () => { sent = true; });
    client.end(body);
  }).catch(() => {
    if (sent) throw new DeliveryOutcomeUnknownError('Webhook 未确认投递结果，已停止自动重试');
    throw new Error('无法连接 Webhook，请检查地址和网络');
  });

  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    response.destroy();
    throw new Error(`Webhook 请求失败，HTTP ${status}`);
  }
  if (options.wecom) return wecomReceipt(response);
  response.destroy();
}
