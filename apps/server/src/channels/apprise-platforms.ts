import { BadRequestException } from '@nestjs/common';
import { APPRISE_WEBHOOK, APPRISE_WECOM } from './supported-channels';

export interface ChannelFormField {
  key: string;
  label: string;
  type: 'password' | 'select';
  required: boolean;
  placeholder?: string;
  defaultValue?: string;
  options?: { label: string; value: string }[];
}

export interface ChannelFormSchema {
  fields: ChannelFormField[];
}

export interface ApprisePlatformDefinition {
  id: typeof APPRISE_WECOM | typeof APPRISE_WEBHOOK;
  label: string;
  message: string;
  helpUrl?: string;
  form: ChannelFormSchema;
  buildUrl(values: Record<string, string>): string;
}

const METHODS = ['POST', 'PUT', 'DELETE', 'GET'];
const WECOM_ENDPOINT = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send';

function endpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BadRequestException('Webhook URL 格式无效');
  }
  if (!/^https?:\/\//i.test(raw) || !url.hostname) {
    throw new BadRequestException('Webhook URL 必须是 HTTP 或 HTTPS 地址');
  }
  if (url.username || url.password || url.hash || /[\r\n\t]/.test(raw)) {
    throw new BadRequestException('Webhook URL 不能包含用户名、密码、片段或控制字符');
  }
  return url;
}

// Keep both public IDs and v1 form field names so existing local bindings
// continue to work when the desktop package has no Python or Apprise CLI.
export const APPRISE_PLATFORMS: readonly ApprisePlatformDefinition[] = [
  {
    id: APPRISE_WECOM,
    label: '企业微信机器人',
    message: '粘贴企业微信群机器人的完整 Webhook URL 或 Key。',
    helpUrl: 'https://developer.work.weixin.qq.com/document/path/91770',
    form: { fields: [
      { key: 'key', label: 'Webhook URL 或 Key', type: 'password', required: true },
    ] },
    buildUrl(values) {
      let key = values.key || '';
      if (/^https?:/i.test(key)) {
        const url = endpoint(key);
        // Older forms also allowed an http: URL as the key input. Delivery
        // always uses the fixed HTTPS address below.
        url.protocol = 'https:';
        if (url.origin + url.pathname !== WECOM_ENDPOINT || url.searchParams.getAll('key').length !== 1) {
          throw new BadRequestException('企业微信 Webhook URL 格式无效');
        }
        key = url.searchParams.get('key') || '';
      }
      if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new BadRequestException('Webhook Key 格式无效');
      return `${WECOM_ENDPOINT}?key=${key}`;
    },
  },
  {
    id: APPRISE_WEBHOOK,
    label: '通用 Webhook',
    message: '向自有 HTTP 接口发送 JSON，完整通知文本在 body 字段中。建议使用 HTTPS 和 POST。',
    form: { fields: [
      { key: 'url', label: 'Webhook URL', type: 'password', required: true, placeholder: 'https://example.com/hooks/ai-monitor' },
      {
        key: 'method', label: '请求方法', type: 'select', required: true, defaultValue: 'POST',
        options: METHODS.map((value) => ({ label: value, value })),
      },
      { key: 'bearerToken', label: 'Bearer Token', type: 'password', required: false },
    ] },
    buildUrl(values) {
      if (!METHODS.includes(values.method || '')) throw new BadRequestException('请求方法不受支持');
      if (values.bearerToken && !/^[\x21-\x7e]+$/.test(values.bearerToken)) {
        throw new BadRequestException('Bearer Token 格式无效');
      }
      return endpoint(values.url || '').href;
    },
  },
];

export function apprisePlatform(id: string): ApprisePlatformDefinition {
  const definition = APPRISE_PLATFORMS.find((item) => item.id === id);
  if (!definition) throw new BadRequestException('未知通知通道');
  return definition;
}

export function normalizePlatformValues(
  definition: ApprisePlatformDefinition,
  input: Record<string, unknown>,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const item of definition.form.fields) {
    const value = input[item.key] === undefined ? item.defaultValue ?? '' : input[item.key];
    if (typeof value !== 'string') throw new BadRequestException(`${item.label}格式无效`);
    if (value.length > 4096) throw new BadRequestException(`${item.label}内容过长`);
    if (item.required && !value.trim()) throw new BadRequestException(`${item.label}不能为空`);
    values[item.key] = item.key === 'method' ? value.trim().toUpperCase() : value.trim();
  }
  definition.buildUrl(values);
  return values;
}
