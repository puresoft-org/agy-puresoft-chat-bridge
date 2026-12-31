import { serverBase } from '../vendor/bridge-core/sdk/http.ts'
import {
  DEFAULT_SERVER_URL,
  type BotEffort,
  type BotMapping,
  type BotPermissionMode,
  type BotRoutingMode,
  type BridgeConfig,
} from './types.ts'

export class BridgeError extends Error {}

export function isValidBotToken(token: string): boolean {
  return /^psb_[A-Za-z0-9_-]{1,512}$/.test(token)
}

const VALID_MODES = new Set<BotRoutingMode>(['dedicated', 'home'])
const VALID_PERMISSIONS = new Set<BotPermissionMode>(['default', 'accept-edits', 'auto', 'skip-permissions'])
const VALID_EFFORTS = new Set<BotEffort>(['', 'low', 'medium', 'high', 'xhigh', 'max'])

export function parseAllowedUsernames(raw: string): string[] {
  const items = raw
    .toLowerCase()
    .split(/[\s,，;；]+/)
    .map(v => v.trim().replace(/^@/, ''))
    .filter(Boolean)
  const unique = [...new Set(items)]
  for (const name of unique) {
    if (!/^[a-z0-9_]{2,32}$/.test(name)) {
      throw new BridgeError(`白名单用户名格式无效：${name}（仅允许 2-32 位小写字母、数字和下划线）`)
    }
  }
  return unique
}

export function normalizeBotMapping(raw: unknown): BotMapping {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BridgeError('Bot 映射项必须是对象')
  }
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(id)) {
    throw new BridgeError('Bot 映射 ID 仅允许 1-48 位字母、数字、下划线或连字符')
  }

  // Accept legacy `orcaBot` field transparently as `name` for painless config migration.
  const rawName = typeof r.name === 'string' ? r.name : (typeof r.orcaBot === 'string' ? r.orcaBot : '')
  const name = rawName.trim()
  if (!name || name.length > 100 || /[\x00-\x1f]/.test(name)) {
    throw new BridgeError(`Bot「${id}」显示名称无效`)
  }

  const defaultMode = (typeof r.defaultMode === 'string' && r.defaultMode.trim() ? r.defaultMode.trim() : 'home') as BotRoutingMode
  if (!VALID_MODES.has(defaultMode)) {
    throw new BridgeError(`Bot「${id}」defaultMode 必须是 dedicated 或 home`)
  }

  const homeConversationId = typeof r.homeConversationId === 'string' && r.homeConversationId.trim()
    ? r.homeConversationId.trim()
    : undefined
  if (homeConversationId && !/^[A-Za-z0-9_/-]{1,128}$/.test(homeConversationId)) {
    throw new BridgeError(`Bot「${id}」绑定的桌面主会话 ID 格式无效`)
  }

  const workspace = typeof r.workspace === 'string' && r.workspace.trim() ? r.workspace.trim() : undefined
  if (workspace && /[\x00-\x1f]/.test(workspace)) {
    throw new BridgeError(`Bot「${id}」workspace 路径包含非法控制字符`)
  }

  const agent = typeof r.agent === 'string' && r.agent.trim() ? r.agent.trim() : undefined
  if (agent && !/^[a-zA-Z0-9_.-]{1,64}$/.test(agent)) {
    throw new BridgeError(`Bot「${id}」agent 名称格式无效`)
  }

  const model = typeof r.model === 'string' && r.model.trim() ? r.model.trim() : undefined
  if (model && (model.length > 80 || /[\x00-\x1f]/.test(model))) {
    throw new BridgeError(`Bot「${id}」model 名称格式无效`)
  }

  const effort = (typeof r.effort === 'string' ? r.effort.trim() : '') as BotEffort
  if (!VALID_EFFORTS.has(effort)) {
    throw new BridgeError(`Bot「${id}」effort 仅支持 low、medium、high、xhigh 或 max`)
  }

  const permissionMode = (typeof r.permissionMode === 'string' && r.permissionMode.trim()
    ? r.permissionMode.trim()
    : 'default') as BotPermissionMode
  if (!VALID_PERMISSIONS.has(permissionMode)) {
    throw new BridgeError(`Bot「${id}」permissionMode 无效`)
  }

  const streamReplies = r.streamReplies === undefined ? true : Boolean(r.streamReplies)

  return {
    id,
    name,
    defaultMode,
    ...(homeConversationId ? { homeConversationId } : {}),
    ...(workspace ? { workspace } : {}),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    permissionMode,
    streamReplies,
  }
}

export interface ParsedBridgeSettings {
  config: BridgeConfig
  allowed: string[]
}

export function parseBridgeConfig(raw: Record<string, unknown>, strictActive = false): ParsedBridgeSettings {
  let serverUrl: string
  try {
    serverUrl = serverBase(typeof raw.serverUrl === 'string' && raw.serverUrl.trim() ? raw.serverUrl.trim() : DEFAULT_SERVER_URL)
  } catch {
    throw new BridgeError('serverUrl 格式无效')
  }

  const parsedUrl = new URL(serverUrl)
  if (parsedUrl.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(parsedUrl.hostname)) {
    throw new BridgeError('非本机 Puresoft 服务器必须使用 HTTPS')
  }

  const allowAllGroupMembers = raw.allowAllGroupMembers === undefined ? false : Boolean(raw.allowAllGroupMembers)
  if (raw.allowAllGroupMembers !== undefined && typeof raw.allowAllGroupMembers !== 'boolean') {
    throw new BridgeError('allowAllGroupMembers 必须是布尔值')
  }

  const allowedRaw = typeof raw.allowedUsernames === 'string' ? raw.allowedUsernames.trim() : ''
  const allowed = allowedRaw ? parseAllowedUsernames(allowedRaw) : []

  const rawMappings = Array.isArray(raw.botMappings) ? raw.botMappings : []
  if (rawMappings.length > 32) {
    throw new BridgeError('botMappings 最多支持 32 个 Bot 映射')
  }
  const seen = new Set<string>()
  const botMappings: BotMapping[] = []
  for (const item of rawMappings) {
    const normalized = normalizeBotMapping(item)
    if (seen.has(normalized.id)) {
      throw new BridgeError(`重复的 Bot 映射 ID：${normalized.id}`)
    }
    seen.add(normalized.id)
    botMappings.push(normalized)
  }

  if ((allowAllGroupMembers || strictActive || botMappings.length > 0) && strictActive && !allowed.length) {
    throw new BridgeError('启用 Bot 桥接时，allowedUsernames 至少需要配置一名白名单管理员')
  }
  if (allowAllGroupMembers && !allowed.length) {
    throw new BridgeError('开启「允许所有群成员 @ 触发」前，allowedUsernames 至少需要配置一名白名单管理员')
  }

  const agyCli = typeof raw.agyCli === 'string' && raw.agyCli.trim() ? raw.agyCli.trim() : undefined
  if (agyCli && /[\x00-\x1f]/.test(agyCli)) {
    throw new BridgeError('agyCli 路径包含非法控制字符')
  }

  const panelTitle = typeof raw.panelTitle === 'string' && raw.panelTitle.trim() ? raw.panelTitle.trim() : undefined
  if (panelTitle && (panelTitle.length > 48 || /[\x00-\x1f]/.test(panelTitle))) {
    throw new BridgeError('入口与面板显示名称长度需在 1-48 个字符以内且不含控制字符')
  }

  return {
    config: {
      serverUrl,
      allowedUsernames: allowed.join(', '),
      allowAllGroupMembers,
      ...(panelTitle ? { panelTitle } : {}),
      ...(agyCli ? { agyCli } : {}),
      botMappings,
    },
    allowed,
  }
}
