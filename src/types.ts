export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export const PLUGIN_SCHEMA_URL = 'https://antigravity.google/schemas/v1/plugin.json'
export const PLUGIN_NAME = 'puresoft-chat-bridge'
export const PLUGIN_DISPLAY_NAME = 'Puresoft Bot'
export const PLUGIN_VERSION = '1.0.0'
export const SERVER_NAME = 'bridge'
export const SIDECAR_NAME = 'bot-bridge'
export const OPEN_BRIDGE_TOOL = 'open_bridge'
export const BRIDGE_STATUS_TOOL = 'bridge_status'
export const BRIDGE_REPLY_TOOL = 'bridge_reply'
export const PANEL_TITLE = 'Puresoft Bot'
export const UI_RESOURCE_URI = 'ui://puresoft-chat-bridge/main.html'
export const EVENTS_RESOURCE_URI = 'puresoft-bridge://events'
export const UI_RESOURCE_MIME = 'text/html;profile=mcp-app'
export const MCP_APPS_PROTOCOL_VERSION = '2026-01-26'
export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui'
export const AGY_UI_EXTENSION_ID = 'com.google.antigravity/ui'
export const DEFAULT_SERVER_URL = 'https://kr.puresoft.dpdns.org/chat'

export const GET_SNAPSHOT_TOOL = 'bridge_getSnapshot'
export const SAVE_CONFIG_TOOL = 'bridge_saveConfig'
export const SAVE_TOKEN_TOOL = 'bridge_saveToken'
export const DELETE_TOKEN_TOOL = 'bridge_deleteToken'
export const RELOAD_BRIDGE_TOOL = 'bridge_reload'
export const RESET_ROUTES_TOOL = 'bridge_resetRoutes'
export const POLL_EVENTS_TOOL = 'bridge_pollEvents'

export const INTERNAL_APP_TOOLS = [
  GET_SNAPSHOT_TOOL,
  SAVE_CONFIG_TOOL,
  SAVE_TOKEN_TOOL,
  DELETE_TOKEN_TOOL,
  RELOAD_BRIDGE_TOOL,
  RESET_ROUTES_TOOL,
  POLL_EVENTS_TOOL,
] as const

export type BotPermissionMode = 'default' | 'accept-edits' | 'auto' | 'skip-permissions'
export type BotEffort = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type BotRoutingMode = 'dedicated' | 'home'

export interface BotMapping {
  id: string
  name: string
  defaultMode: BotRoutingMode
  homeConversationId?: string
  workspace?: string
  agent?: string
  model?: string
  effort?: BotEffort
  permissionMode?: BotPermissionMode
  streamReplies?: boolean
}

export interface BridgeConfig {
  serverUrl: string
  allowedUsernames: string
  allowAllGroupMembers: boolean
  panelTitle?: string
  agyCli?: string
  botMappings: BotMapping[]
}

export type BotConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'unconfigured'
  | 'error'

export interface DesktopConversationSummary {
  id: string
  title: string
  runState?: string
  updatedAt?: string
}

export interface BridgeReplyInput {
  ticketId: string
  body: string
  summary?: string
  files?: string[]
}

export interface BridgeReplyResult {
  deliveredParts: number
  uploadedImages: number
  conversationId: string
}

export interface BotRuntimeStatus extends BotMapping {
  tokenSet: boolean
  state: BotConnectionState
  botUsername?: string
  botDisplayName?: string
  botUserId?: string
  activeTurns: number
  boundRouteCount: number
  homeConversationId?: string
  homeConversationTitle?: string
  lastError?: string
}

export interface BridgeLogEntry {
  seq: number
  at: string
  level: 'info' | 'error'
  botId?: string
  text: string
}

export interface BuildIdentity {
  buildVersion: string
  buildHash: string
  buildTime: number
}

export interface BridgeSnapshot extends BuildIdentity {
  mode: 'daemon' | 'direct'
  isSidecar?: boolean
  driver?: 'desktop-agentapi' | 'agy-cli'
  daemonPid: number
  startedAt: string
  dataDir: string
  agyCliPath: string
  agyCliAvailable: boolean
  agyCliDetail: string
  config: BridgeConfig
  allowedList: string[]
  desktopConversations: DesktopConversationSummary[]
  bots: BotRuntimeStatus[]
  logs: BridgeLogEntry[]
  eventCursor: number
  eventEpoch: string
}

export interface BridgePollResult {
  cursor: number
  epoch: string
  changed: boolean
  reset: boolean
  snapshot?: BridgeSnapshot
}

export interface ToolEnvelopeOk<T = unknown> {
  ok: true
  data: T
}

export interface ToolEnvelopeErr {
  ok: false
  error: string
  code?: string
}

export type ToolEnvelope<T = unknown> = ToolEnvelopeOk<T> | ToolEnvelopeErr

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: string | number
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0'
  id: string | number
  result: unknown
}

export interface JsonRpcError {
  jsonrpc: '2.0'
  id: string | number | null
  error: {
    code: number
    message: string
    data?: unknown
  }
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcSuccess | JsonRpcError
