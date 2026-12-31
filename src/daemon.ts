import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import net from 'node:net'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { PuresoftBotClient, type BotClientOptions } from '../vendor/bridge-core/sdk/client.ts'
import { LocalAgyCli, type AgyCliRunner } from './agy-cli.ts'
import { DesktopAgentApi, type HostLsCredentials } from './desktop-agentapi.ts'
import { BridgeRouter, homeKeyForBot, routeKeyPrefix, type ActiveBotConnection } from './router.ts'
import { atomicWriteJson, hardenPathPermissions, type AclHardener, type SecureDataStore } from './secure-store.ts'
import { BridgeError, isValidBotToken, parseBridgeConfig } from './settings.ts'
import {
  PLUGIN_VERSION,
  type BotConnectionState,
  type BotMapping,
  type BotRuntimeStatus,
  type BridgeConfig,
  type BridgeLogEntry,
  type BridgePollResult,
  type BridgeReplyInput,
  type BridgeReplyResult,
  type BridgeSnapshot,
  type BuildIdentity,
  type DesktopConversationSummary,
} from './types.ts'

export interface BridgeBackend {
  getSnapshot(): Promise<BridgeSnapshot>
  saveConfig(input: Partial<BridgeConfig>): Promise<BridgeSnapshot>
  saveToken(botId: string, token: string): Promise<BridgeSnapshot>
  deleteToken(botId: string): Promise<BridgeSnapshot>
  deliverReply(input: BridgeReplyInput): Promise<BridgeReplyResult>
  syncHostEnv?(creds: HostLsCredentials): Promise<void>
  reload(): Promise<BridgeSnapshot>
  resetRoutes(botId?: string): Promise<BridgeSnapshot>
  pollEvents(afterSeq: number, expectedEpoch?: string): Promise<BridgePollResult>
  subscribeEvents(onUpdate: () => void): Promise<() => Promise<void>>
  close(): Promise<void>
}

interface ManagedConnection extends ActiveBotConnection {
  controller: AbortController
  token: string
  pendingTasks: Set<Promise<void>>
  lastError?: string
}

const MAX_LOGS = 80
const DAEMON_META_FILE = 'daemon.json'
const DAEMON_LOCK_FILE = 'daemon.lock'
const AUTH_TIMEOUT_MS = 5_000
const LOCK_STALE_MS = 15_000

export interface DaemonMetadata extends BuildIdentity {
  pid: number
  pipePath: string
  token: string
  startedAt: string
}

interface IpcRequest {
  type: 'req'
  id: number
  method: string
  params?: Record<string, unknown>
}

interface IpcResponse {
  type: 'res'
  id: number
  ok: boolean
  data?: unknown
  error?: string
  code?: string
}

interface IpcNotification {
  type: 'notify'
  method: string
  params?: Record<string, unknown>
}

type IpcEnvelope = IpcRequest | IpcResponse | IpcNotification

export function resolveUserIdentity(): string {
  try {
    const info = userInfo()
    if (info.username) return info.username.toLowerCase()
  } catch {
    // Ignore restricted environments.
  }
  return (process.env.USERNAME || process.env.USER || 'user').toLowerCase()
}

export function computeDaemonPipePath(
  dataDir: string,
  userIdentity = resolveUserIdentity(),
  platform: NodeJS.Platform = process.platform,
): string {
  const normalizedDir = platform === 'win32' ? resolve(dataDir).toLowerCase() : resolve(dataDir)
  if (platform === 'win32') {
    const hash = createHash('sha256')
      .update(`${userIdentity}\0${normalizedDir}`)
      .digest('hex')
      .slice(0, 24)
    return `\\\\.\\pipe\\puresoft-chat-agy-bridge-${hash}`
  }
  return join(normalizedDir, 'bridge.sock')
}

function parseSemver(version: string): [number, number, number] {
  const match = version.trim().match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!match) return [0, 0, 0]
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function shouldReplaceDaemon(running: BuildIdentity, incoming: BuildIdentity): boolean {
  const pa = parseSemver(incoming.buildVersion)
  const pb = parseSemver(running.buildVersion)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i]
  }
  if (incoming.buildHash && running.buildHash && incoming.buildHash !== running.buildHash) {
    return incoming.buildTime >= running.buildTime
  }
  return false
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return timingSafeEqual(bufA, bufB)
}

function sanitizeLogText(text: string): string {
  return text
    .replace(/psb_[A-Za-z0-9_-]+/g, 'psb_***')
    .replace(/psc_[A-Za-z0-9_-]+/g, 'psc_***')
    .replace(/([?&]signature=)[^&\s]+/gi, '$1***')
}

export interface DirectBridgeBackendOptions {
  store: SecureDataStore
  buildIdentity?: BuildIdentity
  mode?: 'daemon' | 'direct'
  isSidecar?: boolean
  desktopApi?: DesktopAgentApi | false
  createBotClient?: (options: BotClientOptions) => PuresoftBotClient
  createCliRunner?: (configuredPath?: string) => AgyCliRunner
  onStderrLog?: (line: string) => void
}

export class DirectBridgeBackend implements BridgeBackend {
  private readonly store: SecureDataStore
  private readonly buildIdentity: BuildIdentity
  private readonly mode: 'daemon' | 'direct'
  private readonly isSidecar: boolean
  private readonly desktopApi?: DesktopAgentApi
  private readonly createBotClient: (options: BotClientOptions) => PuresoftBotClient
  private readonly createCliRunner: (configuredPath?: string) => AgyCliRunner
  private readonly onStderrLog?: (line: string) => void
  private readonly router: BridgeRouter
  private readonly connections = new Map<string, ManagedConnection>()
  private readonly logs: BridgeLogEntry[] = []
  private readonly listeners = new Set<() => void>()
  private readonly startedAt = new Date().toISOString()
  readonly epoch = randomUUID()

  private cliRunner: AgyCliRunner
  private cliProbeCache?: { path: string; checkedAt: number; available: boolean; detail: string }
  private desktopConvsCache?: { checkedAt: number; items: DesktopConversationSummary[] }
  private currentConfig: BridgeConfig = {
    serverUrl: 'https://kr.puresoft.dpdns.org/chat',
    allowedUsernames: '',
    allowAllGroupMembers: false,
    botMappings: [],
  }
  private currentAllowed: string[] = []
  private currentTokens = new Map<string, string>()
  private logSeq = 0
  private eventSeq = 0
  private notifyTimer?: ReturnType<typeof setTimeout>
  private reloadQueue = Promise.resolve()
  private started = false
  private closed = false

  constructor(options: DirectBridgeBackendOptions) {
    this.store = options.store
    this.mode = options.mode ?? 'direct'
    this.isSidecar = options.isSidecar ?? (process.env.PURESOFT_IS_SIDECAR === '1' || Boolean(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR))
    this.buildIdentity = options.buildIdentity ?? {
      buildVersion: PLUGIN_VERSION,
      buildHash: 'dev',
      buildTime: 0,
    }
    this.createBotClient = options.createBotClient ?? (opts => new PuresoftBotClient(opts))
    this.createCliRunner = options.createCliRunner ?? (configured => new LocalAgyCli(configured))
    this.onStderrLog = options.onStderrLog
    this.cliRunner = this.createCliRunner()
    if (options.desktopApi === false) {
      this.desktopApi = undefined
    } else if (options.desktopApi) {
      this.desktopApi = options.desktopApi
    } else if (!options.createCliRunner) {
      this.desktopApi = new DesktopAgentApi()
    }

    this.router = new BridgeRouter(
      this.store.state,
      () => this.cliRunner,
      (text, isError = false, botId) => this.recordLog(text, isError, botId),
      () => this.desktopApi,
    )
  }

  get cursor(): number {
    return this.eventSeq
  }

  get activeConnectionCount(): number {
    return this.connections.size
  }

  recordLog(rawText: string, isError = false, botId?: string): void {
    const clean = sanitizeLogText(rawText)
    const entry: BridgeLogEntry = {
      seq: ++this.logSeq,
      at: new Date().toISOString(),
      level: isError ? 'error' : 'info',
      ...(botId ? { botId } : {}),
      text: clean,
    }
    this.logs.push(entry)
    if (this.logs.length > MAX_LOGS) {
      this.logs.splice(0, this.logs.length - MAX_LOGS)
    }
    this.onStderrLog?.(JSON.stringify({
      time: entry.at,
      level: entry.level,
      ...(botId ? { bot: botId } : {}),
      message: clean,
    }))
    this.bumpEvent()
  }

  private bumpEvent(): void {
    this.eventSeq++
    if (this.closed || !this.listeners.size || this.notifyTimer) return
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined
      if (this.closed) return
      for (const fn of this.listeners) {
        try { fn() } catch { /* isolate */ }
      }
    }, 20)
    this.notifyTimer.unref?.()
  }

  async ensureStarted(): Promise<void> {
    if (this.started) return
    this.started = true
    await this.reload()
  }

  private async probeCliStatus(): Promise<{ path: string; available: boolean; detail: string; driver: 'desktop-agentapi' | 'agy-cli' }> {
    if (!this.currentConfig.agyCli?.trim() && this.desktopApi?.isAvailable) {
      const displayPath = this.desktopApi.spec?.displayPath ?? 'agentapi'
      return {
        path: displayPath,
        available: true,
        detail: `Antigravity Desktop 实时会话 (${displayPath})`,
        driver: 'desktop-agentapi',
      }
    }
    const execPath = this.cliRunner.executable
    const now = Date.now()
    if (this.cliProbeCache && this.cliProbeCache.path === execPath && now - this.cliProbeCache.checkedAt < 15_000) {
      return {
        path: execPath,
        available: this.cliProbeCache.available,
        detail: this.cliProbeCache.detail,
        driver: 'agy-cli',
      }
    }
    const res = await this.cliRunner.probe()
    this.cliProbeCache = {
      path: execPath,
      checkedAt: now,
      available: res.available,
      detail: res.detail,
    }
    return { path: execPath, ...res, driver: 'agy-cli' }
  }

  private async listDesktopConvsCached(): Promise<DesktopConversationSummary[]> {
    if (!this.desktopApi) return []
    const now = Date.now()
    if (this.desktopConvsCache && now - this.desktopConvsCache.checkedAt < 4_000) {
      return this.desktopConvsCache.items
    }
    const items = await this.desktopApi.listDesktopConversations()
    if (items.length > 0 || !this.desktopConvsCache) {
      this.desktopConvsCache = { checkedAt: now, items }
    }
    return this.desktopConvsCache?.items ?? []
  }

  async syncHostEnv(creds: HostLsCredentials): Promise<void> {
    if (!this.desktopApi) return
    this.desktopApi.updateCredentials(creds)
    this.desktopConvsCache = undefined
  }

  async deliverReply(input: BridgeReplyInput): Promise<BridgeReplyResult> {
    await this.ensureStarted()
    return this.router.replies.deliverReply(input)
  }

  private createManagedConnection(
    mapping: BotMapping,
    token: string,
    config: BridgeConfig,
    allowed: string[],
  ): ManagedConnection {
    const controller = new AbortController()
    const signal = controller.signal
    const client = this.createBotClient({
      baseUrl: config.serverUrl,
      token,
      signal,
    })

    const conn: ManagedConnection = {
      client,
      bot: { ...mapping },
      token,
      state: 'connecting',
      activeTurns: 0,
      signal,
      controller,
      pendingTasks: new Set(),
      onActivityChange: () => this.bumpEvent(),
    }

    client.on('bot.ready', ({ bot }) => {
      if (signal.aborted) return
      conn.selfUserId = bot.user_id
      conn.selfUsername = bot.username
      conn.selfDisplayName = bot.display_name
      conn.lastError = undefined
      this.bumpEvent()
    })

    client.on('state', nextState => {
      if (signal.aborted) return
      conn.state = nextState
      if (nextState === 'connected') {
        conn.lastError = undefined
        this.recordLog('已连接 Puresoft Bot WebSocket', false, mapping.id)
      } else if (nextState === 'reconnecting') {
        this.recordLog('连接断开，正在重连…', true, mapping.id)
      } else {
        this.bumpEvent()
      }
    })

    client.on('error', err => {
      if (signal.aborted) return
      conn.lastError = sanitizeLogText(err?.message || '连接或消息异常，请检查服务器和 Bot Token')
      this.recordLog('连接或鉴权异常，请检查服务器地址和 Bot Token', true, mapping.id)
    })

    client.on('message.received', event => {
      if (signal.aborted) return
      const task = this.router.receive(conn, config, allowed, event)
      conn.pendingTasks.add(task)
      void task.finally(() => {
        conn.pendingTasks.delete(task)
        this.bumpEvent()
      })
    })

    return conn
  }

  private async retireConnections(keep?: Map<string, ManagedConnection>): Promise<void> {
    const pending: Promise<void>[] = []
    for (const [id, conn] of this.connections) {
      if (keep?.get(id) === conn) continue
      conn.controller.abort()
      conn.client.disconnect()
      pending.push(...conn.pendingTasks)
    }
    if (pending.length) {
      await Promise.allSettled(pending)
    }
    if (!keep) {
      await this.router.replies.drain()
    }
    await this.store.state.flush()
  }

  async reload(): Promise<BridgeSnapshot> {
    const job = this.reloadQueue.then(async () => {
      const rawConfig = await this.store.config.readRaw()
      const parsed = parseBridgeConfig(rawConfig, false)
      const rawSecrets = await this.store.secrets.getAll()

      const validTokens = new Map<string, string>()
      for (const bot of parsed.config.botMappings) {
        const rawTok = rawSecrets[`botToken:${bot.id}`] ?? rawSecrets[bot.id]
        if (!rawTok) continue
        if (!isValidBotToken(rawTok.trim())) {
          this.recordLog('保存的 Bot Token 格式无效，已跳过连接', true, bot.id)
          continue
        }
        validTokens.set(bot.id, rawTok.trim())
      }

      if ((this.currentConfig.agyCli ?? '') !== (parsed.config.agyCli ?? '')) {
        this.cliRunner = this.createCliRunner(parsed.config.agyCli)
        this.cliProbeCache = undefined
      }

      const canReuseGlobals =
        this.currentConfig.serverUrl === parsed.config.serverUrl &&
        this.currentConfig.allowAllGroupMembers === parsed.config.allowAllGroupMembers &&
        this.currentAllowed.join(',') === parsed.allowed.join(',')

      const nextConnections = new Map<string, ManagedConnection>()
      if (parsed.allowed.length > 0) {
        for (const mapping of parsed.config.botMappings) {
          const token = validTokens.get(mapping.id)
          if (!token) continue
          const existing = this.connections.get(mapping.id)
          const sameBot =
            canReuseGlobals &&
            existing &&
            existing.token === token &&
            JSON.stringify(existing.bot) === JSON.stringify(mapping)
          nextConnections.set(
            mapping.id,
            sameBot ? existing : this.createManagedConnection(mapping, token, parsed.config, parsed.allowed),
          )
        }
      } else if (parsed.config.botMappings.length > 0 && validTokens.size > 0) {
        this.recordLog('尚未配置白名单管理员用户名（allowedUsernames），已暂停启动 Bot 连接', true)
      }

      const prevConnections = new Map(this.connections)
      await this.retireConnections(nextConnections)

      this.connections.clear()
      for (const [id, conn] of nextConnections) {
        this.connections.set(id, conn)
        if (prevConnections.get(id) !== conn) {
          conn.client.connect()
        }
      }

      this.currentConfig = parsed.config
      this.currentAllowed = parsed.allowed
      this.currentTokens = validTokens
      this.started = true
      this.bumpEvent()
    })
    this.reloadQueue = job.catch(() => {})
    await job
    return this.getSnapshot()
  }

  async saveConfig(input: Partial<BridgeConfig>): Promise<BridgeSnapshot> {
    const currentRaw = await this.store.config.readRaw()
    const merged: Record<string, unknown> = {
      ...currentRaw,
      ...(input.serverUrl !== undefined ? { serverUrl: input.serverUrl } : {}),
      ...(input.allowedUsernames !== undefined ? { allowedUsernames: input.allowedUsernames } : {}),
      ...(input.allowAllGroupMembers !== undefined ? { allowAllGroupMembers: input.allowAllGroupMembers } : {}),
      ...(input.panelTitle !== undefined ? { panelTitle: input.panelTitle || undefined } : {}),
      ...(input.agyCli !== undefined ? { agyCli: input.agyCli || undefined } : {}),
      ...(input.botMappings !== undefined ? { botMappings: input.botMappings } : {}),
    }
    if (!merged.panelTitle) delete merged.panelTitle
    if (!merged.agyCli) delete merged.agyCli
    const validated = parseBridgeConfig(merged, false)
    await this.store.config.writeRaw(validated.config as unknown as Record<string, unknown>)
    this.recordLog(`已保存桥接配置（Bot 数量：${validated.config.botMappings.length}，白名单：${validated.allowed.length} 人）`)
    return this.reload()
  }

  async saveToken(botId: string, token: string): Promise<BridgeSnapshot> {
    const trimmedId = botId.trim()
    const trimmedToken = token.trim()
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(trimmedId)) {
      throw new BridgeError('Bot ID 格式无效')
    }
    if (!isValidBotToken(trimmedToken)) {
      throw new BridgeError('请输入有效的 Puresoft Bot Token（以 psb_ 开头）')
    }
    await this.store.secrets.set(`botToken:${trimmedId}`, trimmedToken)
    // Clean legacy unprefixed entry if present so secrets stay normalized.
    await this.store.secrets.delete(trimmedId).catch(() => {})
    this.recordLog('已加密保存 Bot Token', false, trimmedId)
    return this.reload()
  }

  async deleteToken(botId: string): Promise<BridgeSnapshot> {
    const trimmedId = botId.trim()
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(trimmedId)) {
      throw new BridgeError('Bot ID 格式无效')
    }
    await this.store.secrets.delete(`botToken:${trimmedId}`)
    await this.store.secrets.delete(trimmedId).catch(() => {})
    this.recordLog('已清除 Bot Token 并断开连接', false, trimmedId)
    return this.reload()
  }

  async resetRoutes(botId?: string): Promise<BridgeSnapshot> {
    if (botId?.trim()) {
      const id = botId.trim()
      const removedRoutes = await this.store.state.deleteByPrefix(routeKeyPrefix(id))
      const removedHome = await this.store.state.deleteByPrefix(`home:${id}:`)
      this.recordLog(`已重置会话路由绑定（清理 ${removedRoutes + removedHome} 条记录）`, false, id)
    } else {
      const r1 = await this.store.state.deleteByPrefix('route:')
      const r2 = await this.store.state.deleteByPrefix('home:')
      this.recordLog(`已重置全部 Bot 会话路由绑定（清理 ${r1 + r2} 条记录）`)
    }
    this.bumpEvent()
    return this.getSnapshot()
  }

  async getSnapshot(): Promise<BridgeSnapshot> {
    await this.ensureStarted()
    const [allState, cliStatus, desktopConversations] = await Promise.all([
      this.store.state.getAll(),
      this.probeCliStatus(),
      this.listDesktopConvsCached(),
    ])
    const stateKeys = Object.keys(allState)
    const convTitleMap = new Map(desktopConversations.map(c => [c.id, c.title]))

    const bots: BotRuntimeStatus[] = this.currentConfig.botMappings.map(mapping => {
      const tokenSet = this.currentTokens.has(mapping.id)
      const conn = this.connections.get(mapping.id)
      const prefix = routeKeyPrefix(mapping.id)
      const boundRouteCount = stateKeys.filter(k => k.startsWith(prefix)).length
      const homeKey = homeKeyForBot(this.currentConfig.serverUrl, mapping.id)
      const homeVal = allState[homeKey]
      const effectiveHomeId = mapping.homeConversationId?.trim() || (typeof homeVal === 'string' && homeVal ? homeVal : undefined)
      const homeConversationTitle = effectiveHomeId ? convTitleMap.get(effectiveHomeId) : undefined

      let state: BotConnectionState = 'unconfigured'
      if (tokenSet) {
        if (!this.currentAllowed.length) {
          state = 'error'
        } else if (conn) {
          state = (conn.state as BotConnectionState) || 'disconnected'
        } else {
          state = 'disconnected'
        }
      }

      const activeTurns = (conn?.activeTurns ?? 0) + this.router.replies.activeCountForBot(mapping.id)

      return {
        ...mapping,
        tokenSet,
        state,
        ...(conn?.selfUsername ? { botUsername: conn.selfUsername } : {}),
        ...(conn?.selfDisplayName ? { botDisplayName: conn.selfDisplayName } : {}),
        ...(conn?.selfUserId ? { botUserId: conn.selfUserId } : {}),
        activeTurns,
        boundRouteCount,
        ...(effectiveHomeId ? { homeConversationId: effectiveHomeId } : {}),
        ...(homeConversationTitle ? { homeConversationTitle } : {}),
        ...(!this.currentAllowed.length && tokenSet
          ? { lastError: '请先配置至少一名白名单管理员用户名' }
          : conn?.lastError
            ? { lastError: conn.lastError }
            : {}),
      }
    })

    return {
      mode: this.mode,
      isSidecar: this.isSidecar,
      driver: cliStatus.driver,
      daemonPid: process.pid,
      startedAt: this.startedAt,
      ...this.buildIdentity,
      dataDir: this.store.dataDir,
      agyCliPath: cliStatus.path,
      agyCliAvailable: cliStatus.available,
      agyCliDetail: cliStatus.detail,
      config: structuredClone(this.currentConfig),
      allowedList: [...this.currentAllowed],
      desktopConversations,
      bots,
      logs: [...this.logs],
      eventCursor: this.eventSeq,
      eventEpoch: this.epoch,
    }
  }

  async pollEvents(afterSeq: number, expectedEpoch?: string): Promise<BridgePollResult> {
    await this.ensureStarted()
    const epochMismatch = expectedEpoch !== undefined && expectedEpoch !== '' && expectedEpoch !== this.epoch
    const cursorAhead = afterSeq > 0 && afterSeq > this.eventSeq
    const reset = epochMismatch || cursorAhead
    const changed = reset || this.eventSeq > afterSeq
    return {
      cursor: this.eventSeq,
      epoch: this.epoch,
      changed,
      reset,
      ...(changed ? { snapshot: await this.getSnapshot() } : {}),
    }
  }

  async subscribeEvents(onUpdate: () => void): Promise<() => Promise<void>> {
    this.listeners.add(onUpdate)
    return async () => {
      this.listeners.delete(onUpdate)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.notifyTimer) {
      clearTimeout(this.notifyTimer)
      this.notifyTimer = undefined
    }
    this.listeners.clear()
    await this.retireConnections()
  }
}

async function readDaemonMetadata(dataDir: string): Promise<DaemonMetadata | null> {
  try {
    const raw = await readFile(join(dataDir, DAEMON_META_FILE), 'utf8')
    const parsed = JSON.parse(raw) as Partial<DaemonMetadata>
    if (
      typeof parsed?.pid === 'number' &&
      typeof parsed?.pipePath === 'string' &&
      typeof parsed?.token === 'string' &&
      typeof parsed?.buildVersion === 'string' &&
      typeof parsed?.buildHash === 'string'
    ) {
      return {
        pid: parsed.pid,
        pipePath: parsed.pipePath,
        token: parsed.token,
        buildVersion: parsed.buildVersion,
        buildHash: parsed.buildHash,
        buildTime: typeof parsed.buildTime === 'number' ? parsed.buildTime : 0,
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date(0).toISOString(),
      }
    }
  } catch {
    // Missing or unreadable metadata.
  }
  return null
}

function probeSocketAlive(pipePath: string, timeoutMs: number): Promise<boolean> {
  return new Promise(resolveFn => {
    const socket = net.connect(pipePath)
    const timer = setTimeout(() => {
      socket.destroy()
      resolveFn(false)
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolveFn(true)
    })
    socket.once('error', () => {
      clearTimeout(timer)
      socket.destroy()
      resolveFn(false)
    })
  })
}

function delay(ms: number): Promise<void> {
  return new Promise(resolveFn => setTimeout(resolveFn, ms))
}

interface DaemonClientConn {
  id: string
  socket: net.Socket
  authenticated: boolean
  subscribed: boolean
  authTimer?: ReturnType<typeof setTimeout>
}

export interface LocalBridgeDaemonOptions {
  store: SecureDataStore
  buildIdentity: BuildIdentity
  pipePath?: string
  hardenAcl?: AclHardener
  createBotClient?: (options: BotClientOptions) => PuresoftBotClient
  createCliRunner?: (configuredPath?: string) => AgyCliRunner
  ownershipCheckMs?: number
  onStderrLog?: (line: string) => void
  onShutdown?: (reason: string) => void
}

export class LocalBridgeDaemon {
  private readonly store: SecureDataStore
  private readonly buildIdentity: BuildIdentity
  private readonly pipePath: string
  private readonly hardener: AclHardener
  private readonly token = randomBytes(32).toString('hex')
  private readonly ownershipCheckMs: number
  private readonly onShutdown?: (reason: string) => void
  private readonly backend: DirectBridgeBackend
  private readonly clients = new Map<string, DaemonClientConn>()
  private readonly startedAt = new Date().toISOString()

  private server?: net.Server
  private unsubscribeBackend?: () => Promise<void>
  private ownershipTimer?: ReturnType<typeof setInterval>
  private started = false
  private closed = false

  constructor(options: LocalBridgeDaemonOptions) {
    this.store = options.store
    this.buildIdentity = options.buildIdentity
    this.pipePath = options.pipePath ?? computeDaemonPipePath(options.store.dataDir)
    this.hardener = options.hardenAcl ?? ((target, isDir) => hardenPathPermissions(target, isDir))
    this.ownershipCheckMs = options.ownershipCheckMs ?? 10_000
    this.onShutdown = options.onShutdown

    this.backend = new DirectBridgeBackend({
      store: options.store,
      buildIdentity: options.buildIdentity,
      mode: 'daemon',
      createBotClient: options.createBotClient,
      createCliRunner: options.createCliRunner,
      onStderrLog: options.onStderrLog,
    })
  }

  get directBackend(): DirectBridgeBackend {
    return this.backend
  }

  get endpoint(): string {
    return this.pipePath
  }

  private broadcastUpdated(): void {
    if (this.closed) return
    const payload = JSON.stringify({
      type: 'notify',
      method: 'bridge.updated',
      params: { cursor: this.backend.cursor, epoch: this.backend.epoch },
    } satisfies IpcNotification) + '\n'
    for (const client of this.clients.values()) {
      if (!client.authenticated || !client.subscribed || client.socket.destroyed) continue
      try { client.socket.write(payload) } catch { /* cleanup on close */ }
    }
  }

  async start(): Promise<DaemonMetadata> {
    if (this.started) {
      return {
        pid: process.pid,
        pipePath: this.pipePath,
        token: this.token,
        ...this.buildIdentity,
        startedAt: this.startedAt,
      }
    }

    await mkdir(this.store.dataDir, { recursive: true, mode: 0o700 })
    await this.hardener(this.store.dataDir, true).catch(() => {})

    if (process.platform !== 'win32' && existsSync(this.pipePath)) {
      const alive = await probeSocketAlive(this.pipePath, 500)
      if (!alive) await unlink(this.pipePath).catch(() => {})
    }

    const server = net.createServer(socket => this.handleConnection(socket))
    await new Promise<void>((resolveFn, rejectFn) => {
      const onError = (err: Error) => rejectFn(err)
      server.once('error', onError)
      server.listen(this.pipePath, () => {
        server.off('error', onError)
        resolveFn()
      })
    })
    if (process.platform !== 'win32') {
      await chmod(this.pipePath, 0o600).catch(() => {})
    }
    this.server = server
    this.started = true

    await this.backend.ensureStarted()
    this.unsubscribeBackend = await this.backend.subscribeEvents(() => {
      this.broadcastUpdated()
    })

    const metadata: DaemonMetadata = {
      pid: process.pid,
      pipePath: this.pipePath,
      token: this.token,
      ...this.buildIdentity,
      startedAt: this.startedAt,
    }
    await atomicWriteJson(join(this.store.dataDir, DAEMON_META_FILE), metadata, true, this.hardener)

    if (this.ownershipCheckMs > 0) {
      this.ownershipTimer = setInterval(() => {
        void this.verifyOwnership()
      }, this.ownershipCheckMs)
      this.ownershipTimer.unref?.()
    }
    return metadata
  }

  private async verifyOwnership(): Promise<void> {
    if (this.closed) return
    const meta = await readDaemonMetadata(this.store.dataDir)
    if (!meta || meta.pid !== process.pid || !safeTokenEquals(meta.token, this.token)) {
      void this.close('superseded')
    }
  }

  private handleConnection(socket: net.Socket): void {
    const connId = randomUUID()
    const conn: DaemonClientConn = {
      id: connId,
      socket,
      authenticated: false,
      subscribed: false,
    }
    this.clients.set(connId, conn)

    conn.authTimer = setTimeout(() => {
      if (!conn.authenticated) socket.destroy()
    }, AUTH_TIMEOUT_MS)
    conn.authTimer.unref?.()

    const rl = createInterface({ input: socket, crlfDelay: Infinity })
    const write = (msg: IpcEnvelope) => {
      if (!socket.destroyed) {
        try { socket.write(JSON.stringify(msg) + '\n') } catch { /* ignore */ }
      }
    }

    rl.on('line', line => {
      const trimmed = line.trim()
      if (!trimmed) return
      let parsed: Partial<IpcRequest>
      try {
        parsed = JSON.parse(trimmed) as Partial<IpcRequest>
      } catch {
        socket.destroy()
        return
      }
      if (parsed.type !== 'req' || typeof parsed.id !== 'number' || typeof parsed.method !== 'string') {
        socket.destroy()
        return
      }
      const reqId = parsed.id
      const method = parsed.method
      const params = (parsed.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params))
        ? parsed.params as Record<string, unknown>
        : {}

      if (!conn.authenticated) {
        if (method !== 'daemon.auth' || typeof params.token !== 'string' || !safeTokenEquals(params.token, this.token)) {
          write({ type: 'res', id: reqId, ok: false, error: 'Unauthorized', code: 'UNAUTHORIZED' })
          socket.destroy()
          return
        }
        conn.authenticated = true
        clearTimeout(conn.authTimer)
        conn.authTimer = undefined
        void this.backend.getSnapshot().then(snap => {
          write({ type: 'res', id: reqId, ok: true, data: snap })
        })
        return
      }

      void this.dispatchRequest(conn, method, params)
        .then(data => write({ type: 'res', id: reqId, ok: true, data: data === undefined ? null : data }))
        .catch(err => write({
          type: 'res',
          id: reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }))
    })

    const cleanup = () => {
      clearTimeout(conn.authTimer)
      rl.close()
      this.clients.delete(connId)
    }
    socket.on('close', cleanup)
    socket.on('error', () => socket.destroy())
  }

  private async dispatchRequest(
    conn: DaemonClientConn,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case 'daemon.getSnapshot':
        return this.backend.getSnapshot()
      case 'daemon.saveConfig':
        return this.backend.saveConfig((params.config as Partial<BridgeConfig>) ?? {})
      case 'daemon.saveToken':
        return this.backend.saveToken(String(params.botId ?? ''), String(params.token ?? ''))
      case 'daemon.deleteToken':
        return this.backend.deleteToken(String(params.botId ?? ''))
      case 'daemon.reply':
        return this.backend.deliverReply({
          ticketId: String(params.ticketId ?? ''),
          body: String(params.body ?? ''),
          ...(typeof params.summary === 'string' ? { summary: params.summary } : {}),
          ...(Array.isArray(params.files) ? { files: params.files.map(String) } : {}),
        })
      case 'daemon.syncHostEnv':
        await this.backend.syncHostEnv({
          ...(typeof params.lsAddress === 'string' ? { lsAddress: params.lsAddress } : {}),
          ...(typeof params.csrfToken === 'string' ? { csrfToken: params.csrfToken } : {}),
          ...(typeof params.appDataDir === 'string' ? { appDataDir: params.appDataDir } : {}),
        })
        return { ok: true }
      case 'daemon.reload':
        return this.backend.reload()
      case 'daemon.resetRoutes':
        return this.backend.resetRoutes(typeof params.botId === 'string' ? params.botId : undefined)
      case 'daemon.pollEvents':
        return this.backend.pollEvents(
          typeof params.afterSeq === 'number' && params.afterSeq >= 0 ? params.afterSeq : 0,
          typeof params.epoch === 'string' ? params.epoch : undefined,
        )
      case 'daemon.subscribe':
        conn.subscribed = true
        return { cursor: this.backend.cursor, epoch: this.backend.epoch }
      case 'daemon.unsubscribe':
        conn.subscribed = false
        return { ok: true }
      case 'daemon.shutdown': {
        const reason = typeof params.reason === 'string' ? params.reason : 'shutdown'
        setTimeout(() => { void this.close(reason) }, 10)
        return { ok: true, pid: process.pid }
      }
      default:
        throw new BridgeError(`Unknown daemon IPC method: ${method}`)
    }
  }

  async close(reason = 'close'): Promise<void> {
    if (this.closed) return
    this.closed = true
    clearInterval(this.ownershipTimer)

    for (const conn of this.clients.values()) {
      clearTimeout(conn.authTimer)
      if (!conn.socket.destroyed) {
        conn.socket.end()
        conn.socket.destroy()
      }
    }
    this.clients.clear()

    if (this.unsubscribeBackend) {
      await this.unsubscribeBackend().catch(() => {})
      this.unsubscribeBackend = undefined
    }
    if (this.server) {
      const srv = this.server
      this.server = undefined
      await new Promise<void>(resolveFn => srv.close(() => resolveFn()))
    }

    const meta = await readDaemonMetadata(this.store.dataDir)
    if (meta && meta.pid === process.pid && safeTokenEquals(meta.token, this.token)) {
      await unlink(join(this.store.dataDir, DAEMON_META_FILE)).catch(() => {})
    }
    if (process.platform !== 'win32') {
      await unlink(this.pipePath).catch(() => {})
    }

    await this.backend.close().catch(() => {})
    this.onShutdown?.(reason)
  }
}

export interface BridgeIpcClientOptions {
  dataDir: string
  buildIdentity: BuildIdentity
  daemonScriptPath: string
  daemonExecArgv?: string[]
  spawnEnv?: NodeJS.ProcessEnv
  connectTimeoutMs?: number
  startupTimeoutMs?: number
}

export class BridgeIpcClient implements BridgeBackend {
  private readonly dataDir: string
  private readonly buildIdentity: BuildIdentity
  private readonly daemonScriptPath: string
  private readonly daemonExecArgv: string[]
  private readonly spawnEnv?: NodeJS.ProcessEnv
  private readonly connectTimeoutMs: number
  private readonly startupTimeoutMs: number
  private readonly listeners = new Set<() => void>()
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()

  private socket?: net.Socket
  private rl?: ReturnType<typeof createInterface>
  private connecting?: Promise<void>
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private reconnectAttempts = 0
  private nextId = 1
  private subscribed = false
  private closed = false

  constructor(options: BridgeIpcClientOptions) {
    this.dataDir = resolve(options.dataDir)
    this.buildIdentity = options.buildIdentity
    this.daemonScriptPath = options.daemonScriptPath
    this.daemonExecArgv = options.daemonExecArgv ?? []
    this.spawnEnv = options.spawnEnv
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3_000
    this.startupTimeoutMs = options.startupTimeoutMs ?? 12_000
  }

  private detachSocket(reconnect: boolean): void {
    const oldSock = this.socket
    const oldRl = this.rl
    this.socket = undefined
    this.rl = undefined
    oldRl?.close()
    if (oldSock && !oldSock.destroyed) oldSock.destroy()
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Bridge daemon IPC closed'))
    }
    this.pending.clear()
    if (reconnect && !this.closed && this.subscribed) {
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer || this.socket) return
    const waitMs = Math.min(2_500, 150 * 2 ** this.reconnectAttempts++)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      if (this.closed || this.socket) return
      void this.ensureConnected()
        .then(() => {
          for (const fn of this.listeners) {
            try { fn() } catch { /* ignore */ }
          }
        })
        .catch(() => this.scheduleReconnect())
    }, waitMs)
    this.reconnectTimer.unref?.()
  }

  private sendRaw<T>(socket: net.Socket, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolveFn, rejectFn) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectFn(new Error(`Daemon IPC timed out: ${method}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve: v => resolveFn(v as T), reject: rejectFn, timer })
      try {
        socket.write(JSON.stringify({ type: 'req', id, method, params } satisfies IpcRequest) + '\n')
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        rejectFn(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private attachSocket(socket: net.Socket): void {
    this.socket = socket
    const rl = createInterface({ input: socket, crlfDelay: Infinity })
    this.rl = rl
    rl.on('line', line => {
      const trimmed = line.trim()
      if (!trimmed) return
      let parsed: IpcEnvelope
      try { parsed = JSON.parse(trimmed) as IpcEnvelope } catch { return }
      if (parsed.type === 'res' && typeof parsed.id === 'number') {
        const entry = this.pending.get(parsed.id)
        if (!entry) return
        this.pending.delete(parsed.id)
        clearTimeout(entry.timer)
        if (parsed.ok) entry.resolve(parsed.data)
        else entry.reject(new BridgeError(parsed.error || 'Daemon RPC failed'))
        return
      }
      if (parsed.type === 'notify' && parsed.method === 'bridge.updated') {
        for (const fn of this.listeners) {
          try { fn() } catch { /* ignore */ }
        }
      }
    })
    socket.on('close', () => {
      if (this.socket === socket) this.detachSocket(true)
    })
    socket.on('error', () => socket.destroy())
  }

  private async tryConnectExisting(): Promise<'connected' | 'outdated' | 'unavailable'> {
    const meta = await readDaemonMetadata(this.dataDir)
    if (!meta || !isProcessAlive(meta.pid)) return 'unavailable'

    let socket: net.Socket
    try {
      socket = await new Promise<net.Socket>((resolveFn, rejectFn) => {
        const sock = net.connect(meta.pipePath)
        const timer = setTimeout(() => { sock.destroy(); rejectFn(new Error('timeout')) }, this.connectTimeoutMs)
        sock.once('connect', () => { clearTimeout(timer); resolveFn(sock) })
        sock.once('error', err => { clearTimeout(timer); sock.destroy(); rejectFn(err) })
      })
    } catch {
      return 'unavailable'
    }

    this.attachSocket(socket)
    try {
      const snap = await this.sendRaw<BridgeSnapshot>(socket, 'daemon.auth', { token: meta.token }, this.connectTimeoutMs)
      if (shouldReplaceDaemon(snap, this.buildIdentity)) {
        const wasSidecar = snap.isSidecar === true
        await this.sendRaw(socket, 'daemon.shutdown', { reason: 'upgrade' }, 2_000).catch(() => {})
        this.detachSocket(false)
        const deadline = Date.now() + 3_500
        while (Date.now() < deadline && isProcessAlive(snap.daemonPid)) await delay(60)
        if (wasSidecar) {
          // Give Antigravity App's Sidecar supervisor (`restart_policy: "always"`) priority to respawn
          // the Sidecar with full `agentapi --as-user` privileges before falling back to local spawn.
          const sidecarDeadline = Date.now() + 5_500
          while (Date.now() < sidecarDeadline) {
            await delay(150)
            const freshMeta = await readDaemonMetadata(this.dataDir)
            if (freshMeta && freshMeta.pid !== snap.daemonPid && isProcessAlive(freshMeta.pid)) {
              break
            }
          }
        }
        return 'outdated'
      }
      if (process.env.ANTIGRAVITY_LS_ADDRESS || process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_APP_DATA_DIR) {
        void this.sendRaw(socket, 'daemon.syncHostEnv', {
          lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
          csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN,
          appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR,
        }, 2_000).catch(() => {})
      }
      this.reconnectAttempts = 0
      return 'connected'
    } catch {
      this.detachSocket(false)
      return 'unavailable'
    }
  }

  private async tryAcquireLock(): Promise<boolean> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    const lockPath = join(this.dataDir, DAEMON_LOCK_FILE)
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8') }
      finally { await handle.close() }
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      try {
        const [raw, info] = await Promise.all([readFile(lockPath, 'utf8'), stat(lockPath)])
        const parsed = JSON.parse(raw) as { pid?: number }
        const alive = typeof parsed.pid === 'number' && isProcessAlive(parsed.pid)
        if (!alive || Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {})
        }
      } catch { /* ignore */ }
      return false
    }
  }

  async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error('Bridge IPC client closed')
    if (this.socket && !this.socket.destroyed) return
    if (this.connecting) return this.connecting
    this.connecting = this.connectOrSpawn().finally(() => { this.connecting = undefined })
    return this.connecting
  }

  private async connectOrSpawn(): Promise<void> {
    const deadline = Date.now() + this.startupTimeoutMs
    while (Date.now() < deadline) {
      if (this.closed) throw new Error('Closed')
      if ((await this.tryConnectExisting()) === 'connected') {
        if (this.subscribed && this.socket) {
          await this.sendRaw(this.socket, 'daemon.subscribe', {}, this.connectTimeoutMs)
        }
        return
      }
      const locked = await this.tryAcquireLock()
      if (!locked) {
        await delay(70)
        continue
      }
      try {
        if ((await this.tryConnectExisting()) === 'connected') {
          if (this.subscribed && this.socket) {
            await this.sendRaw(this.socket, 'daemon.subscribe', {}, this.connectTimeoutMs)
          }
          return
        }
        const child = spawn(
          process.execPath,
          [...this.daemonExecArgv, this.daemonScriptPath, '--data-dir', this.dataDir],
          {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: this.spawnEnv ? { ...process.env, ...this.spawnEnv } : process.env,
          },
        )
        child.unref()
        let exited = false
        child.once('exit', () => { exited = true })

        const waitUntil = Math.min(deadline, Date.now() + 8_000)
        while (Date.now() < waitUntil) {
          if ((await this.tryConnectExisting()) === 'connected') {
            if (this.subscribed && this.socket) {
              await this.sendRaw(this.socket, 'daemon.subscribe', {}, this.connectTimeoutMs)
            }
            return
          }
          if (exited) break
          await delay(60)
        }
      } finally {
        await unlink(join(this.dataDir, DAEMON_LOCK_FILE)).catch(() => {})
      }
    }
    throw new Error('无法连接或启动本地 Puresoft Bot Bridge 守护进程')
  }

  private async request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    await this.ensureConnected()
    if (!this.socket || this.socket.destroyed) throw new Error('Daemon IPC unavailable')
    return this.sendRaw<T>(this.socket, method, params, timeoutMs)
  }

  getSnapshot(): Promise<BridgeSnapshot> {
    return this.request<BridgeSnapshot>('daemon.getSnapshot')
  }

  saveConfig(config: Partial<BridgeConfig>): Promise<BridgeSnapshot> {
    return this.request<BridgeSnapshot>('daemon.saveConfig', { config })
  }

  saveToken(botId: string, token: string): Promise<BridgeSnapshot> {
    return this.request<BridgeSnapshot>('daemon.saveToken', { botId, token })
  }

  deleteToken(botId: string): Promise<BridgeSnapshot> {
    return this.request<BridgeSnapshot>('daemon.deleteToken', { botId })
  }

  deliverReply(input: BridgeReplyInput): Promise<BridgeReplyResult> {
    return this.request<BridgeReplyResult>('daemon.reply', {
      ticketId: input.ticketId,
      body: input.body,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.files !== undefined ? { files: input.files } : {}),
    }, 60_000)
  }

  reload(): Promise<BridgeSnapshot> {
    return this.request<BridgeSnapshot>('daemon.reload')
  }

  resetRoutes(botId?: string): Promise<BridgeSnapshot> {
    return this.request<BridgeSnapshot>('daemon.resetRoutes', botId ? { botId } : {})
  }

  pollEvents(afterSeq: number, expectedEpoch?: string): Promise<BridgePollResult> {
    return this.request<BridgePollResult>('daemon.pollEvents', {
      afterSeq,
      ...(expectedEpoch ? { epoch: expectedEpoch } : {}),
    })
  }

  async subscribeEvents(onUpdate: () => void): Promise<() => Promise<void>> {
    this.listeners.add(onUpdate)
    this.subscribed = true
    await this.request('daemon.subscribe')
    return async () => {
      this.listeners.delete(onUpdate)
      if (!this.listeners.size) {
        this.subscribed = false
        if (this.socket && !this.socket.destroyed) {
          await this.sendRaw(this.socket, 'daemon.unsubscribe', {}, 3_000).catch(() => {})
        }
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.reconnectTimer)
    this.listeners.clear()
    this.detachSocket(false)
  }
}
