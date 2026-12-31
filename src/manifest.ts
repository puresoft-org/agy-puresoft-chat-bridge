import {
  PLUGIN_DISPLAY_NAME,
  PLUGIN_NAME,
  PLUGIN_SCHEMA_URL,
  PLUGIN_VERSION,
  SERVER_NAME,
} from './types.ts'

export interface PluginManifest {
  $schema: string
  name: string
  displayName: string
  version: string
  description: string
  logo: string
  suggestedPrompts: string[]
  author: {
    name: string
    url: string
  }
  homepage: string
  repository: string
  license: string
  keywords: string[]
}

export interface McpConfig {
  mcpServers: Record<string, { command: string; args: string[] }>
}

export interface SidecarManifest {
  display_name: string
  description: string
  command: string
  args: string[]
  restart_policy: 'always' | 'on-failure' | 'never'
}

const ALLOWED_PLUGIN_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'description',
  'version',
  'disabled',
  'logo',
  'suggestedPrompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
])

const ALLOWED_SIDECAR_KEYS = new Set([
  'command',
  'builtin',
  'args',
  'restart_policy',
  'description',
  'env',
  'display_name',
  'agent_permissions',
  'arguments',
])

const DISALLOWED_BRAND_PREFIX = /^(antigravity|gemini|claude|cursor)\b/i

export function createPluginManifest(): PluginManifest {
  return {
    $schema: PLUGIN_SCHEMA_URL,
    name: PLUGIN_NAME,
    displayName: PLUGIN_DISPLAY_NAME,
    version: PLUGIN_VERSION,
    description: '通过后台 Sidecar 将 Puresoft Chat Bot（/bot/ws）桥接至 Google Antigravity 会话，支持白名单鉴权、群上下文缓冲、多模态收发图与侧边栏可视化配置。',
    logo: 'assets/logo.svg',
    suggestedPrompts: [
      '打开 Puresoft Bot 配置与状态面板',
      '查看 Puresoft Bot 当前连接状态与最近日志',
      '介绍如何配置 Puresoft Bot Token、白名单与自定义名称',
    ],
    author: {
      name: 'puresoft-org',
      url: 'https://github.com/puresoft-org',
    },
    homepage: 'https://github.com/puresoft-org/agy-puresoft-chat-bridge',
    repository: 'https://github.com/puresoft-org/agy-puresoft-chat-bridge',
    license: 'MIT',
    keywords: ['puresoft', 'chat', 'bot', 'bridge', 'sidecar', 'mcp-app'],
  }
}

export function createMcpConfig(): McpConfig {
  return {
    mcpServers: {
      [SERVER_NAME]: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/bundle/server.js'],
      },
    },
  }
}

export function createSidecarManifest(): SidecarManifest {
  return {
    display_name: 'Puresoft Bot',
    description: 'Maintains Puresoft Chat Bot WebSocket connections (/bot/ws) and forwards authorized mentions and DMs to Google Antigravity conversations.',
    command: 'node',
    args: ['main.mjs'],
    restart_policy: 'always',
  }
}

export function validatePluginManifest(manifest: unknown): string[] {
  const errors: string[] = []
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return ['plugin.json must be a JSON object']
  }
  const m = manifest as Record<string, unknown>
  for (const key of Object.keys(m)) {
    if (!ALLOWED_PLUGIN_KEYS.has(key)) errors.push(`unknown top-level field in plugin.json: ${key}`)
  }
  if (typeof m.name !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(m.name)) {
    errors.push('name must be lowercase kebab-case')
  } else if (DISALLOWED_BRAND_PREFIX.test(m.name)) {
    errors.push('name must not start with Antigravity, Gemini, Claude, or Cursor')
  }
  if (typeof m.displayName !== 'string' || !m.displayName.trim()) {
    errors.push('displayName must be non-empty')
  } else if (DISALLOWED_BRAND_PREFIX.test(m.displayName.trim())) {
    errors.push('displayName must not start with Antigravity, Gemini, Claude, or Cursor')
  }
  if (typeof m.version !== 'string' || !/^\d+\.\d+\.\d+/.test(m.version)) {
    errors.push('version must be valid semver')
  }
  if (typeof m.description !== 'string' || !m.description.trim()) {
    errors.push('description must be non-empty')
  }
  if (
    typeof m.logo !== 'string' ||
    /^https?:\/\//i.test(m.logo) ||
    m.logo.startsWith('/') ||
    !/\.(svg|png|jpg|jpeg|webp)$/i.test(m.logo)
  ) {
    errors.push('logo must be a relative path ending in .svg, .png, .jpg, .jpeg, or .webp')
  }
  if (
    !Array.isArray(m.suggestedPrompts) ||
    m.suggestedPrompts.length > 3 ||
    !m.suggestedPrompts.every(p => typeof p === 'string' && p.trim().length > 0)
  ) {
    errors.push('suggestedPrompts must be an array of at most 3 non-empty strings')
  }
  return errors
}

export function validateSidecarManifest(sidecar: unknown): string[] {
  const errors: string[] = []
  if (!sidecar || typeof sidecar !== 'object' || Array.isArray(sidecar)) {
    return ['sidecar.json must be a JSON object']
  }
  const s = sidecar as Record<string, unknown>
  for (const key of Object.keys(s)) {
    if (!ALLOWED_SIDECAR_KEYS.has(key)) errors.push(`unknown field in sidecar.json: ${key}`)
  }
  if (typeof s.command !== 'string' || !s.command.trim()) {
    errors.push('sidecar.json command must be a non-empty string')
  }
  if (!Array.isArray(s.args) || !s.args.every(a => typeof a === 'string')) {
    errors.push('sidecar.json args must be a string array')
  }
  if (s.restart_policy !== undefined && !['always', 'on-failure', 'never'].includes(String(s.restart_policy))) {
    errors.push('sidecar.json restart_policy must be always, on-failure, or never')
  }
  return errors
}
