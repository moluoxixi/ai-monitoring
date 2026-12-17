import { describe, expect, it } from 'vitest';
import { APPRISE_PLATFORMS, apprisePlatform, normalizePlatformValues } from '../src/channels/apprise-platforms';

const wecom = apprisePlatform('apprise-wecom');
const webhook = apprisePlatform('apprise-webhook');
const url = 'https://example.com/hooks/ai?source=monitor&source=signed%2Burl';

describe('Webhook forms', () => {
  it('exposes just the two retained credential forms without any saved values', () => {
    expect(APPRISE_PLATFORMS.map((item) => item.id)).toEqual(['apprise-wecom', 'apprise-webhook']);
    expect(wecom.form.fields).toEqual([{ key: 'key', label: 'Webhook URL 或 Key', type: 'password', required: true }]);
    expect(webhook.form.fields).toEqual([
      expect.objectContaining({ key: 'url', type: 'password', required: true }),
      expect.objectContaining({ key: 'method', type: 'select', required: true, defaultValue: 'POST' }),
      expect.objectContaining({ key: 'bearerToken', type: 'password', required: false }),
    ]);
    expect(() => apprisePlatform('apprise-feishu')).toThrow('未知');
  });

  it('accepts a native WeCom URL or key and uses only the official endpoint', () => {
    const target = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc_DEF-123';
    for (const key of [target, target.replace('https:', 'http:'), 'abc_DEF-123']) {
      expect(wecom.buildUrl(normalizePlatformValues(wecom, { key }))).toBe(target);
    }
  });

  it.each(['', 42, 'x?key=1', 'https://example.org/?key=test', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?other=test',
    'https://qyapi.weixin.qq.com/wrong?key=test', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=a&key=b',
  ])('rejects invalid WeCom inputs (%#)', (key) => {
    expect(() => normalizePlatformValues(wecom, { key })).toThrow();
  });

  it('preserves the full request URL and validates methods and credentials locally', () => {
    const values = normalizePlatformValues(webhook, { url, extra: 'ignore' });
    expect(values).toEqual({ url, method: 'POST', bearerToken: '' });
    expect(webhook.buildUrl(values)).toBe(url);
    expect(normalizePlatformValues(webhook, { url, method: 'put' }).method).toBe('PUT');
    for (const invalid of [
      { url: '' }, { url: 'file:///bad' }, { url: 'https://user:secret@example.org' }, { url: 'https://example.org/#fragment' },
      { url, method: 'OPTIONS' }, { url, method: null }, { url, bearerToken: 'test\r\nignored: true' }, { url, bearerToken: 'a'.repeat(4097) },
    ]) expect(() => normalizePlatformValues(webhook, invalid)).toThrow();
  });
});
