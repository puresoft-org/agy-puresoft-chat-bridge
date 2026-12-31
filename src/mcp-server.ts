import { DirectBridgeBackend, type BridgeBackend } from './daemon.ts'
import type { SecureDataStore } from './secure-store.ts'
import { BridgeError } from './settings.ts'
import {
  AGY_UI_EXTENSION_ID,
  BRIDGE_REPLY_TOOL,
  BRIDGE_STATUS_TOOL,
  DELETE_TOKEN_TOOL,
  EVENTS_RESOURCE_URI,
  GET_SNAPSHOT_TOOL,
  MCP_APPS_EXTENSION_ID,
  OPEN_BRIDGE_TOOL,
  PANEL_TITLE,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  POLL_EVENTS_TOOL,
  RELOAD_BRIDGE_TOOL,
  RESET_ROUTES_TOOL,
  SAVE_CONFIG_TOOL,
  SAVE_TOKEN_TOOL,
  SERVER_NAME,
  UI_RESOURCE_MIME,
  UI_RESOURCE_URI,
  type BotMapping,
  type BridgeConfig,
  type BridgePollResult,
  type BridgeSnapshot,
  type JsonRpcError,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcSuccess,
  type ToolEnvelope,
} from './types.ts'

export interface McpBridgeServerOptions {
  backend?: BridgeBackend
  store?: SecureDataStore
  loadAppHtml: () => Promise<string> | string
  sendNotification: (notification: JsonRpcNotification) => void
}

const DEFAULT_MCP_PROTOCOL_VERSION = '2025-11-25'
const MAX_LONG_POLL_WAIT_MS = 15_000

function jsonRpcOk(id: string | number, result: unknown): JsonRpcSuccess {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id: string | number | null, code: number, message: string): JsonRpcError {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function toolResult(envelope: ToolEnvelope, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
  }
}

function resolveEffectivePanelTitle(config?: BridgeConfig): string {
  const custom = config?.panelTitle?.trim()
  return custom ? custom : PANEL_TITLE
}

function formatSnapshotSummary(snap: BridgeSnapshot): string {
  const panelTitle = resolveEffectivePanelTitle(snap.config)
  const connectedCount = snap.bots.filter(b => b.state === 'connected').length
  const lines = [
    `${panelTitle} 服务运行中（模式：${snap.mode}，引擎：${snap.driver === 'desktop-agentapi' ? 'Antigravity 桌面实时会话 (agentapi)' : 'Antigravity CLI'}，PID：${snap.daemonPid}）`,
    `- 服务器地址：${snap.config.serverUrl}`,
    `- 投递通道：${snap.agyCliAvailable ? `就绪 (${snap.agyCliDetail})` : `不可用 (${snap.agyCliDetail})`}`,
    `- 白名单管理员：${snap.allowedList.length ? snap.allowedList.join(', ') : '未配置'}${snap.config.allowAllGroupMembers ? '（已开启群成员 @ 问答）' : ''}`,
    `- Bot 映射：共 ${snap.bots.length} 个（在线 ${connectedCount} 个）`,
  ]
  for (const bot of snap.bots) {
    const tag = bot.botUsername ? ` @${bot.botUsername}` : ''
    const remoteName = bot.botDisplayName && bot.botDisplayName !== bot.name ? ` · Puresoft 昵称：${bot.botDisplayName}` : ''
    const homeDesc = bot.defaultMode === 'home'
      ? ` · 主会话：${bot.homeConversationTitle ? `${bot.homeConversationTitle} (${bot.homeConversationId?.slice(0, 8)})` : (bot.homeConversationId || '首次收到消息自动创建')}`
      : ''
    lines.push(
      `  • ${bot.name} (${bot.id}${tag}${remoteName}) — 状态：${bot.state}，模式：${bot.defaultMode}${homeDesc}，进行中问答：${bot.activeTurns}，已绑定路由：${bot.boundRouteCount}`,
    )
  }
  lines.push(`提示：请在 Antigravity 右侧边栏或 Plugins 全屏视图的「${panelTitle}」面板中配置 Bot Token（psb_...）与自定义名称，切勿将密钥发到对话中。`)
  return lines.join('\n')
}

interface Waiter {
  wake: (updated: boolean) => void
  timer: ReturnType<typeof setTimeout>
}

export class McpBridgeServer {
  private readonly backend: BridgeBackend
  private readonly loadAppHtml: () => Promise<string> | string
  private readonly sendNotification: (notification: JsonRpcNotification) => void
  private readonly waiters = new Set<Waiter>()
  private unsubscribeEvents?: () => Promise<void>
  private resourceSubscribed = false
  private clientSupportsUi = true
  private lastAdvertisedTitle = PANEL_TITLE
  private waitersAborted = false
  private closed = false

  constructor(options: McpBridgeServerOptions) {
    this.loadAppHtml = options.loadAppHtml
    this.sendNotification = options.sendNotification
    if (options.backend) {
      this.backend = options.backend
    } else if (options.store) {
      this.backend = new DirectBridgeBackend({ store: options.store })
    } else {
      throw new Error('McpBridgeServer requires backend or store')
    }
  }

  abortWaiters(): void {
    this.waitersAborted = true
    this.flushWaiters(false)
  }

  private flushWaiters(updated: boolean): void {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.wake(updated)
    }
    this.waiters.clear()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.abortWaiters()
    this.resourceSubscribed = false
    if (this.unsubscribeEvents) {
      const unsub = this.unsubscribeEvents
      this.unsubscribeEvents = undefined
      await unsub().catch(() => {})
    }
    await this.backend.close()
  }

  private async readCurrentPanelTitle(): Promise<string> {
    try {
      const snap = await this.backend.getSnapshot()
      return resolveEffectivePanelTitle(snap.config)
    } catch {
      return PANEL_TITLE
    }
  }

  private maybeNotifyTitleChanged(nextTitle: string): void {
    if (this.closed || nextTitle === this.lastAdvertisedTitle) return
    this.lastAdvertisedTitle = nextTitle
    this.sendNotification({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
      params: {},
    })
  }

  private async ensureBackendListener(): Promise<void> {
    if (this.unsubscribeEvents || this.closed) return
    this.unsubscribeEvents = await this.backend.subscribeEvents(() => {
      if (this.closed) return
      this.flushWaiters(true)
      void this.readCurrentPanelTitle().then(title => this.maybeNotifyTitleChanged(title))
      if (this.resourceSubscribed) {
        this.sendNotification({
          jsonrpc: '2.0',
          method: 'notifications/resources/updated',
          params: { uri: EVENTS_RESOURCE_URI },
        })
      }
    })
  }

  private async maybeDropBackendListener(): Promise<void> {
    if (this.resourceSubscribed || this.waiters.size > 0 || !this.unsubscribeEvents) return
    const unsub = this.unsubscribeEvents
    this.unsubscribeEvents = undefined
    await unsub().catch(() => {})
  }

  private waitForUpdate(waitMs: number): Promise<boolean> {
    if (this.closed || this.waitersAborted || waitMs <= 0) return Promise.resolve(false)
    return new Promise<boolean>(resolveFn => {
      const waiter: Waiter = {
        wake: updated => {
          this.waiters.delete(waiter)
          resolveFn(updated)
        },
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          resolveFn(false)
        }, waitMs),
      }
      waiter.timer.unref?.()
      this.waiters.add(waiter)
    })
  }

  private async pollWithOptionalWait(
    afterSeq: number,
    epoch: string | undefined,
    waitMs: number,
  ): Promise<BridgePollResult> {
    const initial = await this.backend.pollEvents(afterSeq, epoch)
    if (initial.changed || initial.reset || waitMs <= 0 || this.closed || this.waitersAborted) {
      return initial
    }
    await this.ensureBackendListener()
    try {
      const rechecked = await this.backend.pollEvents(afterSeq, epoch)
      if (rechecked.changed || rechecked.reset || this.closed || this.waitersAborted) {
        return rechecked
      }
      const updated = await this.waitForUpdate(waitMs)
      if (!updated || this.closed) return rechecked
      return await this.backend.pollEvents(afterSeq, epoch)
    } finally {
      await this.maybeDropBackendListener()
    }
  }

  async handleMessage(raw: unknown): Promise<JsonRpcSuccess | JsonRpcError | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return jsonRpcError(null, -32600, 'Invalid Request')
    }
    const msg = raw as Partial<JsonRpcRequest>
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return jsonRpcError(msg.id ?? null, -32600, 'Invalid JSON-RPC 2.0 message')
    }
    if (msg.id === undefined || msg.id === null) {
      return null
    }
    const id = msg.id
    const params = (msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params))
      ? msg.params as Record<string, unknown>
      : {}

    try {
      switch (msg.method) {
        case 'initialize': {
          const requestedVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
            ? params.protocolVersion
            : DEFAULT_MCP_PROTOCOL_VERSION

          if (params.capabilities && typeof params.capabilities === 'object' && !Array.isArray(params.capabilities)) {
            const caps = params.capabilities as Record<string, unknown>
            const extensions = (caps.extensions && typeof caps.extensions === 'object' && !Array.isArray(caps.extensions))
              ? caps.extensions as Record<string, unknown>
              : undefined
            this.clientSupportsUi = Boolean(extensions && extensions[MCP_APPS_EXTENSION_ID])
          } else {
            this.clientSupportsUi = true
          }

          return jsonRpcOk(id, {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: true },
              resources: { subscribe: true },
            },
            serverInfo: {
              name: SERVER_NAME,
              version: PLUGIN_VERSION,
            },
          })
        }

        case 'ping':
          return jsonRpcOk(id, {})

        case 'resources/list':
          return jsonRpcOk(id, {
            resources: [
              {
                uri: UI_RESOURCE_URI,
                name: 'Puresoft Bot Bridge Control Panel',
                description: 'Interactive configuration and live status panel for Puresoft Chat Bot Bridge',
                mimeType: UI_RESOURCE_MIME,
              },
              {
                uri: EVENTS_RESOURCE_URI,
                name: 'Puresoft Bot Bridge Events',
                description: 'Incremental state & log updates for Puresoft Bot Bridge',
                mimeType: 'application/json',
              },
            ],
          })

        case 'resources/templates/list':
          return jsonRpcOk(id, { resourceTemplates: [] })

        case 'resources/read': {
          const uri = typeof params.uri === 'string' ? params.uri : ''
          if (uri === UI_RESOURCE_URI) {
            const html = await this.loadAppHtml()
            return jsonRpcOk(id, {
              contents: [
                {
                  uri: UI_RESOURCE_URI,
                  mimeType: UI_RESOURCE_MIME,
                  text: html,
                  _meta: {
                    ui: {
                      prefersBorder: false,
                      permissions: { clipboardWrite: {} },
                    },
                  },
                },
              ],
            })
          }
          if (uri === EVENTS_RESOURCE_URI) {
            const polled = await this.backend.pollEvents(0)
            return jsonRpcOk(id, {
              contents: [
                {
                  uri: EVENTS_RESOURCE_URI,
                  mimeType: 'application/json',
                  text: JSON.stringify(polled),
                },
              ],
            })
          }
          return jsonRpcError(id, -32002, `Resource not found: ${uri}`)
        }

        case 'resources/subscribe': {
          const uri = typeof params.uri === 'string' ? params.uri : ''
          if (uri !== EVENTS_RESOURCE_URI) {
            return jsonRpcError(id, -32002, `Unsupported subscription URI: ${uri}`)
          }
          this.resourceSubscribed = true
          await this.ensureBackendListener()
          return jsonRpcOk(id, {})
        }

        case 'resources/unsubscribe': {
          const uri = typeof params.uri === 'string' ? params.uri : ''
          if (uri === EVENTS_RESOURCE_URI) {
            this.resourceSubscribed = false
            await this.maybeDropBackendListener()
          }
          return jsonRpcOk(id, {})
        }

        case 'tools/list': {
          const activeTitle = await this.readCurrentPanelTitle()
          this.lastAdvertisedTitle = activeTitle
          const openTool: Record<string, unknown> = {
            name: OPEN_BRIDGE_TOOL,
            title: activeTitle,
            description:
              `打开「${activeTitle}」配置与监控面板（Antigravity 右侧边栏或 Plugins 全屏视图），管理 Bot 映射、自定义面板/入口名称、加密保存 psb_... Bot Token、配置白名单并查看实时连接与日志。切勿在对话中索取或粘贴 Bot Token。`,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          }
          if (this.clientSupportsUi) {
            openTool._meta = {
              ui: { resourceUri: UI_RESOURCE_URI },
              [AGY_UI_EXTENSION_ID]: {
                entrypoints: [
                  {
                    type: 'aux_pane',
                    title: activeTitle,
                    tabKey: 'resourceUri',
                    hideFloatingComposer: true,
                  },
                  {
                    type: 'global',
                    title: activeTitle,
                  },
                ],
              },
            }
          }

          const statusTool = {
            name: BRIDGE_STATUS_TOOL,
            title: `查看 ${activeTitle} 状态`,
            description: '只读查询本地 Puresoft Bot 守护进程状态、已配置 Bot 连接情况、绑定桌面主会话与最近脱敏日志。',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          }

          const replyTool = {
            name: BRIDGE_REPLY_TOOL,
            title: '回复 Puresoft 聊天回执',
            description:
              '将当前 Antigravity 桌面会话的回答发回 Puresoft 聊天会话（对应 [Puresoft Chat 来源] 中的 回执 ID / ticketId）。当 body 超过 120 字时请提供不超过 120 字的 summary 折叠摘要；异步任务可先调用一次报告进展，完成后再用同一 ticketId 发送最终结果。',
            inputSchema: {
              type: 'object',
              properties: {
                ticketId: {
                  type: 'string',
                  description: '[Puresoft Chat 来源] 头部标注的回执 ID（如 tkt_...）',
                },
                body: {
                  type: 'string',
                  description: '发送回 Puresoft 聊天的 Markdown 回复正文',
                },
                summary: {
                  type: 'string',
                  description: '可选：正文超过 120 字时的精炼折叠摘要（<= 120 字）',
                },
                files: {
                  type: 'array',
                  items: { type: 'string' },
                  description: '可选：保存在本次问题专用 reply/ 目录中的回传图片文件名列表',
                },
              },
              required: ['ticketId', 'body'],
              additionalProperties: false,
            },
          }

          if (!this.clientSupportsUi) {
            return jsonRpcOk(id, { tools: [openTool, statusTool, replyTool] })
          }

          return jsonRpcOk(id, {
            tools: [
              openTool,
              statusTool,
              replyTool,
              {
                name: GET_SNAPSHOT_TOOL,
                description: 'Internal UI RPC: fetch full bridge snapshot',
                inputSchema: { type: 'object', additionalProperties: false },
                _meta: { ui: { visibility: ['app'] } },
              },
              {
                name: SAVE_CONFIG_TOOL,
                description: 'Internal UI RPC: save bridge configuration and hot-reload connections',
                inputSchema: { type: 'object', additionalProperties: true },
                _meta: { ui: { visibility: ['app'] } },
              },
              {
                name: SAVE_TOKEN_TOOL,
                description: 'Internal UI RPC: encrypt and save a Puresoft Bot Token (psb_...)',
                inputSchema: {
                  type: 'object',
                  properties: {
                    botId: { type: 'string' },
                    token: { type: 'string' },
                  },
                  required: ['botId', 'token'],
                  additionalProperties: false,
                },
                _meta: { ui: { visibility: ['app'] } },
              },
              {
                name: DELETE_TOKEN_TOOL,
                description: 'Internal UI RPC: delete a saved Puresoft Bot Token',
                inputSchema: {
                  type: 'object',
                  properties: { botId: { type: 'string' } },
                  required: ['botId'],
                  additionalProperties: false,
                },
                _meta: { ui: { visibility: ['app'] } },
              },
              {
                name: RELOAD_BRIDGE_TOOL,
                description: 'Internal UI RPC: hot-reload bridge configuration and connections',
                inputSchema: { type: 'object', additionalProperties: false },
                _meta: { ui: { visibility: ['app'] } },
              },
              {
                name: RESET_ROUTES_TOOL,
                description: 'Internal UI RPC: reset persisted Antigravity conversation bindings for one or all Bots',
                inputSchema: {
                  type: 'object',
                  properties: { botId: { type: 'string' } },
                  additionalProperties: false,
                },
                _meta: { ui: { visibility: ['app'] } },
              },
              {
                name: POLL_EVENTS_TOOL,
                description: 'Internal UI RPC: long-poll incremental bridge state updates',
                inputSchema: {
                  type: 'object',
                  properties: {
                    afterSeq: { type: 'number', minimum: 0 },
                    epoch: { type: 'string' },
                    waitMs: { type: 'number', minimum: 0, maximum: MAX_LONG_POLL_WAIT_MS },
                  },
                  additionalProperties: false,
                },
                _meta: { ui: { visibility: ['app'] } },
              },
            ],
          })
        }

        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : ''
          const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? params.arguments as Record<string, unknown>
            : {}

          if (name === OPEN_BRIDGE_TOOL || name === BRIDGE_STATUS_TOOL) {
            try {
              const snap = await this.backend.getSnapshot()
              return jsonRpcOk(id, {
                content: [{ type: 'text', text: formatSnapshotSummary(snap) }],
                structuredContent: {
                  ok: true,
                  plugin: PLUGIN_NAME,
                  daemonPid: snap.daemonPid,
                  agyCliAvailable: snap.agyCliAvailable,
                  botCount: snap.bots.length,
                  connectedCount: snap.bots.filter(b => b.state === 'connected').length,
                },
              })
            } catch (error) {
              return jsonRpcOk(id, {
                isError: true,
                content: [{
                  type: 'text',
                  text: `读取 Puresoft Bot 桥接状态失败：${error instanceof Error ? error.message : String(error)}`,
                }],
              })
            }
          }

          if (name === BRIDGE_REPLY_TOOL) {
            const ticketId = typeof args.ticketId === 'string' ? args.ticketId.trim() : ''
            const body = typeof args.body === 'string' ? args.body : ''
            const summary = typeof args.summary === 'string' ? args.summary : undefined
            const files = Array.isArray(args.files) ? args.files.map(String) : undefined
            if (!ticketId || (!body.trim() && !files?.length)) {
              return jsonRpcOk(id, {
                isError: true,
                content: [{ type: 'text', text: 'bridge_reply 参数缺失：必须提供有效的 ticketId 和非空 body（或 files）' }],
              })
            }
            try {
              const res = await this.backend.deliverReply({
                ticketId,
                body,
                ...(summary !== undefined ? { summary } : {}),
                ...(files !== undefined ? { files } : {}),
              })
              return jsonRpcOk(id, {
                content: [{
                  type: 'text',
                  text: `已将回执 ${ticketId} 发送至 Puresoft 会话（文本分段：${res.deliveredParts}，上传图片：${res.uploadedImages}）。在 10 分钟宽限期内如有异步后续结果，仍可使用同一 ticketId 再次调用 bridge_reply。`,
                }],
                structuredContent: { ok: true, ticketId, ...res },
              })
            } catch (error) {
              return jsonRpcOk(id, {
                isError: true,
                content: [{
                  type: 'text',
                  text: `发送 Puresoft 回执失败：${error instanceof Error ? error.message : String(error)}`,
                }],
              })
            }
          }

          const wrap = async <T>(fn: () => Promise<T>) => {
            try {
              const data = await fn()
              return jsonRpcOk(id, toolResult({ ok: true, data }))
            } catch (error) {
              const message = error instanceof BridgeError || error instanceof Error ? error.message : String(error)
              return jsonRpcOk(id, toolResult({ ok: false, error: message }, true))
            }
          }

          switch (name) {
            case GET_SNAPSHOT_TOOL:
              return wrap(() => this.backend.getSnapshot())

            case SAVE_CONFIG_TOOL: {
              const cfg: Partial<BridgeConfig> = {
                ...(typeof args.serverUrl === 'string' ? { serverUrl: args.serverUrl } : {}),
                ...(typeof args.allowedUsernames === 'string' ? { allowedUsernames: args.allowedUsernames } : {}),
                ...(typeof args.allowAllGroupMembers === 'boolean' ? { allowAllGroupMembers: args.allowAllGroupMembers } : {}),
                ...(args.panelTitle !== undefined ? { panelTitle: typeof args.panelTitle === 'string' ? args.panelTitle : '' } : {}),
                ...(args.agyCli !== undefined ? { agyCli: typeof args.agyCli === 'string' ? args.agyCli : '' } : {}),
                ...(Array.isArray(args.botMappings) ? { botMappings: args.botMappings as BotMapping[] } : {}),
              }
              return wrap(async () => {
                const snap = await this.backend.saveConfig(cfg)
                this.maybeNotifyTitleChanged(resolveEffectivePanelTitle(snap.config))
                return snap
              })
            }

            case SAVE_TOKEN_TOOL:
              return wrap(() => this.backend.saveToken(String(args.botId ?? ''), String(args.token ?? '')))

            case DELETE_TOKEN_TOOL:
              return wrap(() => this.backend.deleteToken(String(args.botId ?? '')))

            case RELOAD_BRIDGE_TOOL:
              return wrap(async () => {
                const snap = await this.backend.reload()
                this.maybeNotifyTitleChanged(resolveEffectivePanelTitle(snap.config))
                return snap
              })

            case RESET_ROUTES_TOOL:
              return wrap(() => this.backend.resetRoutes(typeof args.botId === 'string' ? args.botId : undefined))

            case POLL_EVENTS_TOOL: {
              const afterSeq = typeof args.afterSeq === 'number' && Number.isSafeInteger(args.afterSeq) && args.afterSeq >= 0
                ? args.afterSeq
                : 0
              const epoch = typeof args.epoch === 'string' ? args.epoch : undefined
              const waitMs = typeof args.waitMs === 'number' && Number.isFinite(args.waitMs) && args.waitMs > 0
                ? Math.min(MAX_LONG_POLL_WAIT_MS, Math.floor(args.waitMs))
                : 0
              return wrap(() => this.pollWithOptionalWait(afterSeq, epoch, waitMs))
            }

            default:
              return jsonRpcError(id, -32601, `Unknown tool: ${name}`)
          }
        }

        case 'prompts/list':
          return jsonRpcOk(id, { prompts: [] })

        default:
          return jsonRpcError(id, -32601, `Method not found: ${msg.method}`)
      }
    } catch (error) {
      return jsonRpcError(id, -32603, error instanceof Error ? error.message : String(error))
    }
  }
}

export function serializeJsonRpcLine(message: JsonRpcMessage): string {
  return JSON.stringify(message) + '\n'
}
