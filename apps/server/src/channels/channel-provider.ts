export interface ChannelStatus {
  id: string;
  label: string;
  /** A local notification route exists. This alone does not prove connectivity. */
  bound: boolean;
  error: boolean;
  connected?: boolean;
  gatewayReachable?: boolean;
  reconnecting?: boolean;
  /** Whether the transport's prerequisites are present for a delivery attempt. */
  deliverable?: boolean;
  bindingMode: 'qr' | 'credential' | 'external' | 'none';
  message?: string;
}

export type BindingStartResult =
  | { mode: 'qr'; qrUrl: string; message: string; sessionId: string }
  | { mode: 'credential'; message: string; helpUrl?: string; form?: ChannelFormSchema }
  | { mode: 'external'; message: string };

export interface BindingWaitResult {
  state?: 'pending' | 'awaiting_context' | 'bound' | 'failed' | 'cancelled' | 'expired';
  connected: boolean;
  bound: boolean;
  message: string;
  qrUrl?: string;
}

export interface ChannelProvider {
  readonly ids: readonly string[];
  availableChannels(): string[];
  /** A local-only snapshot must not wait for network or CLI probes. */
  status(options?: { localOnly?: boolean }): Promise<ChannelStatus[]>;
  /**
   * Deliver the already-rendered notification text.
   *
   * Providers are transport adapters only. They must not prepend titles,
   * append metadata, or otherwise rewrite the message.
   */
  send(channel: string, message: string): Promise<void>;
  startBinding?(channel: string, sessionId?: string): Promise<BindingStartResult>;
  bindCredential?(channel: string, credential: string | Record<string, unknown>): Promise<BindingWaitResult>;
  waitBinding?(channel: string, sessionId?: string): Promise<BindingWaitResult>;
  cancelBinding?(channel: string, sessionId?: string): Promise<void>;
  unbind?(channel: string): Promise<boolean>;
}
import type { ChannelFormSchema } from './apprise-platforms';

/**
 * The remote channel may have accepted a message even though its confirmation
 * command failed or timed out. Retrying this error can create duplicate
 * notifications, so delivery workers must treat it as terminal until a user
 * confirms the remote result.
 */
export class DeliveryOutcomeUnknownError extends Error {
  readonly code = 'delivery_outcome_unknown';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DeliveryOutcomeUnknownError';
  }
}


/** The transport was unavailable before the send could have run. */
export class GatewayNotReadyError extends Error {}
