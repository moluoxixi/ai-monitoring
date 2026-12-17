export type EventStatus = 'completed' | 'failed' | 'interrupted' | 'tool_failed' | 'unknown' | string
export type DeliveryState = 'pending' | 'claimed' | 'retrying' | 'sent' | 'dead' | 'archived' | 'unconfirmed' | 'not_configured' | string

export interface MonitorEvent {
  live?: boolean
  id: number
  source_event_id: string
  source: string
  client: string
  kind: string
  status: EventStatus
  title: string
  message: string
  error_code: string | null
  metadata: Record<string, unknown>
  created_at: string
  answer_text?: string
  deliveries?: Delivery[]
  delivery_state?: DeliveryState
  delivery_time?: string | null
}

export interface ChannelStatus {
  id: string
  label: string
  bound: boolean
  error: boolean
  connected?: boolean
  deliverable?: boolean
  gatewayReachable?: boolean
  reconnecting?: boolean
  bindingMode: 'qr' | 'credential' | 'external' | 'none'
  message?: string
}

export interface ChannelFormField {
  key: string
  label: string
  type: 'text' | 'password' | 'url' | 'number' | 'select'
  required: boolean
  placeholder?: string
  defaultValue?: string
  options?: Array<{ label: string; value: string }>
}

export interface ChannelFormSchema {
  fields: ChannelFormField[]
}

export type BindingStartResult =
  | { mode: 'qr'; qrUrl: string; message: string; sessionId: string }
  | { mode: 'credential'; message: string; helpUrl?: string; form?: ChannelFormSchema }
  | { mode: 'external'; message: string }

export interface BindingResult {
  connected: boolean
  bound: boolean
  message: string
}

export interface BindingWaitResult extends BindingResult {
  state: 'pending' | 'awaiting_context' | 'bound' | 'failed' | 'cancelled' | 'expired'
  qrUrl?: string
}

export interface ExtensionAdapter {
  id: string
  active: boolean
  capabilities: {
    completed: boolean
    failed: boolean
    interrupted: boolean
    toolFailed: boolean
    tracing: boolean
  }
}

export interface ExtensionCard {
  key: string
  product: string
  runtime: 'cli' | 'desktop' | 'quest' | 'custom'
  label: string
  adapter: ExtensionAdapter
  event_count: number
  detected: boolean
  cliAvailable: boolean
  running: boolean
  monitorConfigured: boolean
  monitorVerified: boolean
  lastVerifiedAt: string | null
  verificationSource: string | null
  detectionSignals: string[]
}

export interface SessionSourceSummary {
  id: string
  enabled: boolean
  files?: number
  baselineAt?: number
}

export interface ExtensionPayload {
  channels: ChannelStatus[]
  extensions: ExtensionCard[]
  sessionSources: SessionSourceSummary[]
  configurableExtensions: string[]
  visibleExtensions: string[]
  visibleEventCount: number
  otherEventCount: number
  scanScope: 'host' | 'unsupported' | string
  scanStatus: 'reliable' | 'degraded' | 'unavailable' | string
  scannedAt: string | null
  device: DeviceInfo
}

export interface DeviceInfo {
  os: 'windows' | 'macos' | 'linux' | 'other' | string
  label: string
  container: boolean
}

export interface NotificationSettings {
  taskLimit: number
  resultLimit: number
}

export interface MonitorStats {
  events: number
  completed: number
  failed: number
  interrupted: number
  tool_failed: number
  unknown: number
  pending: number
  claimed: number
  retrying: number
  sent: number
  dead: number
  [key: string]: number
}

export interface Delivery {
  id: number
  event_id: number
  channel: string
  state: DeliveryState
  attempts: number
  next_attempt_at: string
  last_error: string | null
  sent_at: string | null
}
