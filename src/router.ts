import { createHash } from 'node:crypto'
import { botReplyParts, prepareBotOutgoingMessage } from '../vendor/bridge-core/bot-outgoing.ts'
import type { AgyCliRunner } from './agy-cli.ts'
import {
  prepareQuestion,
  sendReplyImages,
  summarizeContext,
  type Chat,
  type ContextImageIssue,
  type GroupContextItem,
  type IncomingMessage,
  type PreparedQuestion,
} from './media.ts'
import type { SecureDataStore } from './secure-store.ts'
import { BridgeError } from './settings.ts'
import type { BotMapping, BridgeConfig, JsonValue } from './types.ts'

export interface ActiveBotConnection {
  client: Chat
  bot: BotMapping
  state: string
  selfUserId?: string
  selfUsername?: string
  selfDisplayName?: string
  activeTurns: number
  signal: AbortSignal
  onActivityChange?: () => void
}

export type BridgeLogger = (text: string, error?: boolean, botId?: string, issue?: ContextImageIssue) => void

const GROUP_COMMAND_RE = /^\/[a-zA-Z0-9_\u4e00-\u9fff-]+(?:\s|$)/
const CONTROL_COMMAND_RE = /(?:^|\s)\/(?:home|new|status)(?:\s|$)/i
const CONTEXT_LIMIT = 30
const STREAM_THROTTLE_MS = 250
const SUMMARY_LINE_PREFIX_RE = /^(?:摘要\s*[:：]|\[摘要\s*[:：]|【摘要】\s*[:：]?)/

interface SavedRoute {
  chat: string | null
  seen: string[]
  defaultMode: BotMapping['defaultMode']
  context?: GroupContextItem[]
  lastForwardedSeq?: number
}

function readSavedRoute(raw: JsonValue | undefined, bot: BotMapping): SavedRoute {
  const saved = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? (raw as Partial<SavedRoute>) : null
  const sameMode = (saved?.defaultMode ?? 'dedicated') === bot.defaultMode
  const initial = bot.defaultMode === 'home' ? 'home' : 'new'
  const route: SavedRoute = {
    defaultMode: bot.defaultMode,
    chat: sameMode && typeof saved?.chat === 'string' && saved.chat ? saved.chat : initial,
    seen: Array.isArray(saved?.seen) ? saved.seen.filter((v): v is string => typeof v === 'string') : [],
  }
  if (Array.isArray(saved?.context)) route.context = saved.context as unknown as GroupContextItem[]
  if (typeof saved?.lastForwardedSeq === 'number') route.lastForwardedSeq = saved.lastForwardedSeq
  return route
}

function unreadContext(route: SavedRoute, message: IncomingMessage['message']): GroupContextItem[] {
  const last = route.lastForwardedSeq ?? 0
  return (route.context ?? []).filter(item => item.seq > last && item.seq <= message.seq && item.id !== message.id)
}

function parseControlCommand(rawText: string, selfDisplayName?: string): '/home' | '/new' | '/status' | null {
  let candidate = rawText.trim()
  if (selfDisplayName?.trim()) {
    const escaped = selfDisplayName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    candidate = candidate.replace(new RegExp(`^@${escaped}\\s+`, 'i'), '').trim()
  }
  const stripped = candidate.replace(/^(?:@[A-Za-z0-9_.-]+\s+)+/, '').trim().toLowerCase()
  if (stripped === '/home' || stripped === '/new' || stripped === '/status') {
    return stripped
  }
  return null
}

function formatStreamingPreview(accumulated: string): string | null {
  const trimmedStart = accumulated.replace(/^\s+/, '')
  if (!trimmedStart) return null
  if (SUMMARY_LINE_PREFIX_RE.test(trimmedStart)) {
    const nl = trimmedStart.indexOf('\n')
    if (nl < 0) {
      // Still streaming the first-line summary header; wait until body starts.
      return null
    }
    const body = trimmedStart.slice(nl + 1).replace(/^(?:[ \t]*\r?\n)+/, '')
    return body.trim() ? body.slice(0, 32_000) : null
  }
  return accumulated.slice(0, 32_000)
}

export function routeKeyPrefix(botId: string): string {
  return `route:${botId}:`
}

export function homeKeyForBot(serverUrl: string, botId: string): string {
  const serverHash = createHash('sha256').update(serverUrl).digest('hex').slice(0, 16)
  return `home:${botId}:${serverHash}`
}

export function routeKeyForConversation(serverUrl: string, botId: string, convId: string): string {
  const hash = createHash('sha256').update(JSON.stringify([serverUrl, botId, convId])).digest('hex').slice(0, 32)
  return `${routeKeyPrefix(botId)}${hash}`
}

export class BridgeRouter {
  private readonly queues = new Map<string, Promise<unknown>>()
  private readonly typingTimers = new Map<string, { count: number; timer: ReturnType<typeof setInterval> }>()

  constructor(
    private readonly stateStore: SecureDataStore['state'],
    private readonly getCli: () => AgyCliRunner,
    private readonly log: BridgeLogger,
  ) {}

  private serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key)
    const next = (previous ? previous.then(run, run) : run()).finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key)
    })
    this.queues.set(key, next)
    return next
  }

  private updateRoute(key: string, bot: BotMapping, mutate: (route: SavedRoute) => boolean): Promise<SavedRoute | undefined> {
    return this.serial('state:' + key, async () => {
      const route = readSavedRoute(await this.stateStore.get(key), bot)
      if (!mutate(route)) return undefined
      await this.stateStore.set(key, route as unknown as JsonValue)
      return route
    })
  }

  private startTyping(conn: ActiveBotConnection, convId: string, key: string): () => void {
    let entry = this.typingTimers.get(key)
    if (!entry) {
      const renew = () => { void conn.client.sendTyping(convId, true).catch(() => {}) }
      renew()
      const timer = setInterval(renew, 2_500)
      timer.unref?.()
      entry = { count: 0, timer }
      this.typingTimers.set(key, entry)
    }
    entry.count++
    let stopped = false
    const stop = () => {
      if (stopped) return
      stopped = true
      conn.signal.removeEventListener('abort', stop)
      const current = this.typingTimers.get(key)
      if (!current) return
      if (--current.count <= 0) {
        clearInterval(current.timer)
        this.typingTimers.delete(key)
        void conn.client.sendTyping(convId, false).catch(() => {})
      }
    }
    conn.signal.addEventListener('abort', stop, { once: true })
    return stop
  }

  receive(
    conn: ActiveBotConnection,
    config: BridgeConfig,
    allowedUsernames: string[],
    event: IncomingMessage,
  ): Promise<void> {
    const { bot, signal } = conn
    const { conversation, message } = event
    if (signal.aborted) return Promise.resolve()
    if (!conversation?.id || conversation.id !== message?.conversation_id || !['group', 'dm'].includes(conversation.type)) {
      this.log('会话信息缺失或不匹配，已跳过消息', true, bot.id)
      return Promise.resolve()
    }
    if (conn.selfUserId && (message.sender_id === conn.selfUserId || message.sender?.id === conn.selfUserId)) {
      return Promise.resolve()
    }

    const isGroup = conversation.type === 'group'
    const isHuman =
      message.sender?.type === 'human' &&
      typeof message.sender.username === 'string' &&
      Boolean(message.sender.username.trim())
    const trusted = isHuman && allowedUsernames.includes(message.sender.username.toLowerCase())

    if (message.status !== 'normal' || (!isGroup && !trusted)) {
      this.log('已拦截未授权私聊或非正常状态消息', false, bot.id)
      return Promise.resolve()
    }
    if (typeof message.content !== 'string') return Promise.resolve()
    if (
      isGroup &&
      (!message.id ||
        !Number.isSafeInteger(message.seq) ||
        message.seq < 1 ||
        !['human', 'bot'].includes(message.sender?.type))
    ) {
      return Promise.resolve()
    }

    const key = routeKeyForConversation(config.serverUrl, bot.id, message.conversation_id)
    const text = message.content.trim()
    const adminControl = trusted ? parseControlCommand(text, conn.selfDisplayName || bot.name) : null
    const isGroupTrigger = event.mentioned === true || GROUP_COMMAND_RE.test(text)
    const memberMention =
      config.allowAllGroupMembers && isHuman && event.mentioned === true && !CONTROL_COMMAND_RE.test(text)
    const passive = isGroup && !(trusted ? isGroupTrigger : memberMention)

    const execute = async () => {
      signal.throwIfAborted()
      const route = await this.updateRoute(key, bot, draft => {
        signal.throwIfAborted()
        if (draft.seen.includes(message.id) || draft.context?.some(item => item.id === message.id)) {
          return false
        }
        draft.seen = [...draft.seen.slice(-127), message.id]
        if (passive) {
          if (!trusted && isGroupTrigger) {
            this.log('已拦截非白名单群触发消息并记入被动上下文', false, bot.id)
          }
          draft.context = [...(draft.context ?? []), summarizeContext(message, trusted)]
            .sort((a, b) => a.seq - b.seq)
            .slice(-CONTEXT_LIMIT)
        } else if (adminControl === '/home') {
          draft.chat = 'home'
        } else if (adminControl === '/new') {
          draft.chat = 'new'
        }
        return true
      })

      if (!route || passive) return
      signal.throwIfAborted()

      const convId = message.conversation_id
      const replyText = (content: string) =>
        conn.client.sendMessage(convId, {
          ...prepareBotOutgoingMessage(content),
          reply_to_id: message.id,
        })

      if (adminControl === '/home') {
        await replyText(`已切换至 ${bot.name} 的共享主会话（Home Conversation）`)
        this.log('已响应 /home', false, bot.id)
        return
      }
      if (adminControl === '/new') {
        await replyText('已重置当前聊天会话绑定，下一条消息将创建全新的 Antigravity 会话')
        this.log('已响应 /new', false, bot.id)
        return
      }
      if (adminControl === '/status') {
        const homeKey = homeKeyForBot(config.serverUrl, bot.id)
        const homeConv = await this.stateStore.get(homeKey)
        const bindingLabel =
          route.chat === 'home'
            ? `共享主会话（${typeof homeConv === 'string' && homeConv ? homeConv : '待首次发消息创建'}）`
            : route.chat === 'new' || !route.chat
              ? '独立会话（待下条消息创建）'
              : `独立会话 ID: ${route.chat}`
        const targetExtra = [
          bot.agent ? `Agent: ${bot.agent}` : '',
          bot.model ? `Model: ${bot.model}` : '',
          bot.workspace ? `工作区: ${bot.workspace}` : '',
        ].filter(Boolean).join(' · ')
        const contextLine = isGroup ? `\n未读群聊上下文：${unreadContext(route, message).length} 条` : ''
        await replyText(
          `连接状态：${conn.state}\n` +
          `Bot 映射：${bot.name} (${bot.id})${targetExtra ? `\n运行配置：${targetExtra}` : ''}\n` +
          `会话路由：${bindingLabel}\n` +
          `白名单管理员：${allowedUsernames.length} 人${config.allowAllGroupMembers ? '（群成员 @ 问答已开启 · 沙箱模式）' : ''}` +
          contextLine,
        )
        this.log('已响应 /status', false, bot.id)
        return
      }

      await this.forwardToAntigravity(conn, event, config, allowedUsernames, trusted, route, key)
    }

    return (passive ? execute() : this.serial(key, execute)).catch(error => {
      if (!signal.aborted) {
        this.log(error instanceof BridgeError ? error.message : '消息处理失败', true, bot.id)
      }
    })
  }

  private async forwardToAntigravity(
    conn: ActiveBotConnection,
    event: IncomingMessage,
    config: BridgeConfig,
    allowedUsernames: string[],
    trusted: boolean,
    route: SavedRoute,
    routeKey: string,
  ): Promise<void> {
    const { bot, client, signal } = conn
    const { message } = event
    const convId = message.conversation_id
    const isGroup = event.conversation.type === 'group'
    const homeKey = homeKeyForBot(config.serverUrl, bot.id)

    let targetConversationId: string | undefined
    if (route.chat === 'home') {
      const savedHome = await this.stateStore.get(homeKey)
      if (typeof savedHome === 'string' && savedHome) targetConversationId = savedHome
    } else if (route.chat && route.chat !== 'new') {
      targetConversationId = route.chat
    }

    this.log(`收到消息，正在转交 Antigravity（${bot.name}）`, false, bot.id)
    const stopTyping = this.startTyping(conn, convId, routeKey)
    conn.activeTurns++
    conn.onActivityChange?.()

    let prepared: PreparedQuestion | undefined
    let streamedMessageId: string | undefined
    let lastStreamedPreview = ''
    let lastStreamEditAt = 0
    let streamChain = Promise.resolve()

    const queueStreamingUpdate = (preview: string, force = false) => {
      if (bot.streamReplies === false || signal.aborted) return
      if (preview === lastStreamedPreview) return
      const now = Date.now()
      if (!force && streamedMessageId && now - lastStreamEditAt < STREAM_THROTTLE_MS) return
      lastStreamEditAt = now
      lastStreamedPreview = preview

      streamChain = streamChain.then(async () => {
        if (signal.aborted) return
        if (!streamedMessageId) {
          const created = await client.sendMessage(convId, {
            type: 'text',
            content: preview,
            status: 'streaming',
            reply_to_id: message.id,
          })
          if (created?.id) {
            streamedMessageId = created.id
            stopTyping()
          }
        } else {
          await client.editMessage(convId, streamedMessageId, {
            content: preview,
            status: 'streaming',
          })
        }
      }).catch(() => {
        // Streaming edit errors are non-fatal; final delivery will reconcile.
      })
    }

    try {
      const context = isGroup ? unreadContext(route, message) : []
      const authContext = {
        isGroup,
        context,
        trusted,
        admins: allowedUsernames,
        permissionMode: bot.permissionMode ?? 'default',
        workspace: bot.workspace,
      }

      prepared = await prepareQuestion(
        client,
        event,
        signal,
        authContext,
        issue => this.log(`群聊上下文图片跳过 (seq #${issue.seq}: ${issue.reason})`, true, bot.id, issue),
      )
      signal.throwIfAborted()

      const cli = this.getCli()
      const result = await cli.runTurn({
        bot,
        promptText: prepared.promptText,
        questionDir: prepared.dir,
        conversationId: targetConversationId,
        trusted,
        signal,
        onTextDelta: (_delta, accumulated) => {
          const preview = formatStreamingPreview(accumulated)
          if (preview) queueStreamingUpdate(preview)
        },
      })

      stopTyping()
      await streamChain
      signal.throwIfAborted()

      // Persist updated conversation binding & group watermark before/alongside reply delivery.
      if (route.chat === 'home' && result.conversationId) {
        await this.stateStore.set(homeKey, result.conversationId).catch(() => {
          this.log('共享主会话 ID 保存失败', true, bot.id)
        })
      }
      if ((route.chat !== 'home' && result.conversationId && result.conversationId !== route.chat) || isGroup) {
        await this.updateRoute(routeKey, bot, latest => {
          if (route.chat !== 'home' && result.conversationId) {
            latest.chat = result.conversationId
          }
          if (isGroup) {
            latest.lastForwardedSeq = Math.max(latest.lastForwardedSeq ?? 0, message.seq)
          }
          return true
        }).catch(() => {
          this.log('会话路由状态保存失败', true, bot.id)
        })
      }

      const parts = [...botReplyParts(result.response)]
      if (streamedMessageId) {
        if (parts.length > 0) {
          await client.editMessage(convId, streamedMessageId, {
            content: parts[0].content,
            status: 'normal',
            ...(parts[0].summary ? { summary: parts[0].summary } : {}),
          })
          for (const extraPart of parts.slice(1)) {
            signal.throwIfAborted()
            await client.sendMessage(convId, { ...extraPart, reply_to_id: message.id })
          }
        } else {
          await client.editMessage(convId, streamedMessageId, {
            content: '（已完成）',
            status: 'normal',
          })
        }
      } else {
        for (const part of parts) {
          signal.throwIfAborted()
          await client.sendMessage(convId, { ...part, reply_to_id: message.id })
        }
      }

      if (parts.length > 0) {
        this.log('已回复消息', false, bot.id)
      }

      if (trusted) {
        try {
          const sentImages = await sendReplyImages(
            client,
            convId,
            message.id,
            prepared.output,
            new Set<string>(),
            signal,
          )
          if (sentImages > 0) {
            this.log(`已回传 ${sentImages} 张图片`, false, bot.id)
          }
        } catch {
          if (!signal.aborted) {
            this.log('回传图片上传失败', true, bot.id)
          }
        }
      }
    } catch (error) {
      stopTyping()
      await streamChain
      if (signal.aborted) return
      const reason = error instanceof BridgeError ? error.message : '转交 Antigravity 失败，请检查 CLI 登录状态或配置'
      this.log(reason, true, bot.id)
      if (streamedMessageId) {
        await client.editMessage(convId, streamedMessageId, {
          content: reason,
          status: 'normal',
        }).catch(() => {})
      } else {
        await client.sendMessage(convId, {
          ...prepareBotOutgoingMessage(reason),
          reply_to_id: message.id,
        }).catch(() => {})
      }
    } finally {
      stopTyping()
      conn.activeTurns = Math.max(0, conn.activeTurns - 1)
      conn.onActivityChange?.()
      await prepared?.dispose().catch(() => {})
    }
  }
}
