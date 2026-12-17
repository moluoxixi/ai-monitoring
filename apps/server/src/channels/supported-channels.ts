// Persisted IDs are also used by the outbox. Retiring a transport must never
// make its old rows or saved credentials addressable under a new ID.
export const OPENCLAW_WEIXIN = 'openclaw-weixin';
export const OPENCLAW_QQ = 'openclaw-qq';
export const APPRISE_WECOM = 'apprise-wecom';
export const APPRISE_WEBHOOK = 'apprise-webhook';

export const SUPPORTED_CHANNEL_IDS = [OPENCLAW_WEIXIN, OPENCLAW_QQ, APPRISE_WECOM, APPRISE_WEBHOOK] as const;
export type SupportedChannel = typeof SUPPORTED_CHANNEL_IDS[number];

export function isSupportedChannel(id: string): id is SupportedChannel {
  return SUPPORTED_CHANNEL_IDS.some((channel) => channel === id);
}
