import { botReplyParts } from '../vendor/bridge-core/bot-outgoing.ts'
import type { DesktopAgentApi } from './desktop-agentapi.ts'
import { sendReplyImages, type Chat, type PreparedQuestion } from './media.ts'
import { BridgeError } from './settings.ts'
import type { BridgeReplyInput, BridgeReplyResult } from './types.ts'

export interface TrackedTicketInput {
  ticketId: string
  botId: string
  botName: string
  client: Chat
  signal: AbortSignal
  puresoftConvId: string
  replyToMessageId: string
  desktopConversationId: string
  trusted: boolean
  request: PreparedQuestion
  transcriptBaselineBytes: number
  stopTyping: () => void
  onActivityChange?: () => void
}

interface ActiveTicket extends TrackedTicketInput {
  createdAt: number
  repliedCount: number
  sawWorking: boolean
  idleChecksAfterRun: number
  fallbackCheckedBytes: number
  sentImages: Set<string>
  delivery: Promise<void>
  expiry: ReturnType<typeof setTimeout>
  cancel: () => void
}

const INITIAL_WAIT_MS = 2 * 60 * 60 * 1000 // 2 hours for initial reply (matches Orca `replies.ts`)
const FOLLOWUP_GRACE_MS = 10 * 60 * 1000   // 10 minutes grace window after each reply for async follow-ups

export interface RepliesTrackerOptions {
  log: (text: string, isError?: boolean, botId?: string) => void
  desktopApi?: () => DesktopAgentApi | undefined
  initialWaitMs?: number
  graceMs?: number
  fallbackPollMs?: number
}

export class RepliesTracker {
  private readonly active = new Map<string, ActiveTicket>()
  private readonly cleanups = new Set<Promise<void>>()
  private readonly log: (text: string, isError?: boolean, botId?: string) => void
  private readonly getDesktopApi?: () => DesktopAgentApi | undefined
  private readonly initialWaitMs: number
  private readonly graceMs: number
  private readonly fallbackPollMs: number
  private fallbackTimer?: ReturnType<typeof setInterval>
  private pollingFallback = false

  constructor(options: RepliesTrackerOptions) {
    this.log = options.log
    this.getDesktopApi = options.desktopApi
    this.initialWaitMs = options.initialWaitMs ?? INITIAL_WAIT_MS
    this.graceMs = options.graceMs ?? FOLLOWUP_GRACE_MS
    this.fallbackPollMs = options.fallbackPollMs ?? 2_500
  }

  get activeCount(): number {
    return this.active.size
  }

  activeCountForBot(botId: string): number {
    let count = 0
    for (const item of this.active.values()) {
      // Count tickets awaiting their first reply as active in-progress turns on the UI badge.
      if (item.botId === botId && item.repliedCount === 0) count++
    }
    return count
  }

  track(input: TrackedTicketInput): void {
    input.signal.throwIfAborted()
    if (this.active.has(input.ticketId)) {
      throw new BridgeError(`重复的回执 ID：${input.ticketId}`)
    }

    const cancel = () => {
      input.signal.removeEventListener('abort', cancel)
      clearTimeout(entry.expiry)
      input.stopTyping()
      const existed = this.active.delete(input.ticketId)
      if (!this.active.size && this.fallbackTimer) {
        clearInterval(this.fallbackTimer)
        this.fallbackTimer = undefined
      }
      if (existed) {
        input.onActivityChange?.()
      }
      const cleanup = input.request.dispose().catch(() => {
        this.log('临时问题目录清理失败', true, input.botId)
      }).finally(() => {
        this.cleanups.delete(cleanup)
      })
      this.cleanups.add(cleanup)
    }

    input.signal.addEventListener('abort', cancel, { once: true })

    const entry: ActiveTicket = {
      ...input,
      createdAt: Date.now(),
      repliedCount: 0,
      sawWorking: false,
      idleChecksAfterRun: 0,
      fallbackCheckedBytes: input.transcriptBaselineBytes,
      sentImages: new Set<string>(),
      delivery: Promise.resolve(),
      expiry: setTimeout(() => {
        if (entry.repliedCount === 0) {
          this.log(`等待桌面会话回执已超时 (${input.ticketId})`, true, input.botId)
        }
        cancel()
      }, this.initialWaitMs),
      cancel,
    }
    entry.expiry.unref?.()
    this.active.set(input.ticketId, entry)
    input.onActivityChange?.()
    this.ensureFallbackWatcher()
  }

  async deliverReply(reply: BridgeReplyInput): Promise<BridgeReplyResult> {
    const ticketId = reply.ticketId.trim()
    const item = this.active.get(ticketId)
    if (!item) {
      throw new BridgeError(`未找到待回复或仍在有效期内的回执 ID：${ticketId}（可能已超时或连接已重载）`)
    }

    item.stopTyping()
    const firstReply = item.repliedCount === 0
    item.repliedCount++
    if (firstReply) {
      item.onActivityChange?.()
    }
    clearTimeout(item.expiry)
    item.expiry = setTimeout(item.cancel, this.graceMs)
    item.expiry.unref?.()

    let result: BridgeReplyResult = {
      deliveredParts: 0,
      uploadedImages: 0,
      conversationId: item.puresoftConvId,
    }

    const job = item.delivery.then(async () => {
      result = await this.sendToPuresoft(item, reply)
    })
    item.delivery = job.catch(err => {
      if (!item.signal.aborted) {
        this.log(`发送回复到 Puresoft 失败：${err instanceof Error ? err.message : String(err)}`, true, item.botId)
      }
    })
    await job
    return result
  }

  private async sendToPuresoft(item: ActiveTicket, reply: BridgeReplyInput): Promise<BridgeReplyResult> {
    const { client, signal, puresoftConvId, replyToMessageId, request, botId, trusted } = item
    const body = reply.body ?? ''
    let deliveredParts = 0

    for (const part of botReplyParts(body, reply.summary)) {
      signal.throwIfAborted()
      await client.sendMessage(puresoftConvId, {
        ...part,
        reply_to_id: replyToMessageId,
      })
      deliveredParts++
    }

    if (deliveredParts > 0) {
      this.log(`已回传桌面会话回复 (${item.ticketId})`, false, botId)
    }

    let uploadedImages = 0
    if (trusted) {
      try {
        uploadedImages = await sendReplyImages(
          client,
          puresoftConvId,
          replyToMessageId,
          request.output,
          item.sentImages,
          signal,
          reply.files,
        )
        if (uploadedImages > 0) {
          this.log(`已回传 ${uploadedImages} 张图片 (${item.ticketId})`, false, botId)
        }
      } catch (err) {
        if (!signal.aborted) {
          this.log(`图片回传失败：${err instanceof Error ? err.message : String(err)}`, true, botId)
        }
      }
    }

    return {
      deliveredParts,
      uploadedImages,
      conversationId: puresoftConvId,
    }
  }

  private ensureFallbackWatcher(): void {
    if (this.fallbackTimer || !this.getDesktopApi || this.fallbackPollMs <= 0) return
    this.fallbackTimer = setInterval(() => {
      void this.pollTranscriptFallbacks()
    }, this.fallbackPollMs)
    this.fallbackTimer.unref?.()
  }

  private async pollTranscriptFallbacks(): Promise<void> {
    if (this.pollingFallback || !this.active.size) return
    const api = this.getDesktopApi?.()
    if (!api) return
    this.pollingFallback = true
    try {
      const { inspectTranscriptDelta } = await import('./desktop-agentapi.ts')
      for (const item of [...this.active.values()]) {
        if (item.repliedCount > 0 || item.signal.aborted) continue
        // Give `agentapi` at least 3s to enqueue and transition the conversation into RUNNING.
        if (Date.now() - item.createdAt < 3_000) continue

        const working = await api.isConversationWorking(item.desktopConversationId, item.signal)
        if (working === true) {
          item.sawWorking = true
          item.idleChecksAfterRun = 0
          continue
        }

        // Only inspect transcript once the conversation is confirmed IDLE (or if GetConversation is unreachable after 8s).
        if (working === false) {
          item.idleChecksAfterRun++
        } else if (Date.now() - item.createdAt < 8_000) {
          continue
        }

        if (working === false && !item.sawWorking && item.idleChecksAfterRun < 2) {
          // Wait one more tick so an in-queue message has time to start running.
          continue
        }

        const inspected = await inspectTranscriptDelta(
          api.appDataDir,
          item.desktopConversationId,
          item.transcriptBaselineBytes,
          item.ticketId,
        )
        if (inspected.calledBridgeReply || inspected.waitingOnUserQuestion) {
          // Either `bridge_reply` is already in flight, or the agent asked the Desktop admin a confirmation question!
          continue
        }
        if (inspected.finalResponse && item.repliedCount === 0) {
          await this.deliverReply({
            ticketId: item.ticketId,
            body: inspected.finalResponse,
          }).catch(() => {})
        }
      }
    } finally {
      this.pollingFallback = false
    }
  }

  async drain(): Promise<void> {
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer)
      this.fallbackTimer = undefined
    }
    await Promise.allSettled(this.cleanups)
  }
}
