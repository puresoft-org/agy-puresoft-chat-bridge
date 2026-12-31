import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { BridgeError } from './settings.ts'
import type { BotMapping, DesktopConversationSummary } from './types.ts'

const execFileAsync = promisify(execFile)
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i
const MAX_INLINE_PROMPT_CHARS = 22_000

export interface HostLsCredentials {
  lsAddress?: string
  csrfToken?: string
  appDataDir?: string
}

export interface AgentApiExecutableSpec {
  file: string
  prefixArgs: string[]
  displayPath: string
}

export interface DesktopDispatchRequest {
  bot: BotMapping
  targetConversationId?: string
  title: string
  promptText: string
  bodyFile: string
  signal: AbortSignal
}

export interface DesktopDispatchResult {
  conversationId: string
  createdNew: boolean
  transcriptBaselineBytes: number
}

function quoteCmdArg(arg: string): string {
  if (!/[\s"&|<>^()]/.test(arg)) return arg
  return `"${arg.replace(/"/g, '""')}"`
}

function wrapBatchIfNeeded(
  spec: AgentApiExecutableSpec,
  subArgs: string[],
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  const fullArgs = [...spec.prefixArgs, ...subArgs]
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(spec.file)) {
    const commandLine = [quoteCmdArg(spec.file), ...fullArgs.map(quoteCmdArg)].join(' ')
    return {
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      windowsVerbatimArguments: true,
    }
  }
  return { file: spec.file, args: fullArgs }
}

export function resolveAgentApiSpec(env: NodeJS.ProcessEnv = process.env): AgentApiExecutableSpec | null {
  const directExe = env.ANTIGRAVITY_AGENTAPI_EXE?.trim()
  if (directExe && existsSync(directExe)) {
    return {
      file: directExe,
      prefixArgs: ['agentapi'],
      displayPath: `${directExe} agentapi`,
    }
  }

  if (process.platform === 'win32') {
    const batPath = join(homedir(), '.gemini', 'antigravity', 'bin', 'agentapi.bat')
    if (existsSync(batPath)) {
      try {
        const content = readFileSync(batPath, 'utf8')
        const match = content.match(/"([^"]+language_server\.exe)"\s+agentapi/i)
        if (match?.[1] && existsSync(match[1])) {
          return {
            file: match[1],
            prefixArgs: ['agentapi'],
            displayPath: `${match[1]} agentapi`,
          }
        }
      } catch {
        // Fall through to .bat wrapper.
      }
      return {
        file: batPath,
        prefixArgs: [],
        displayPath: batPath,
      }
    }
    const appLs = join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe')
    if (existsSync(appLs)) {
      return {
        file: appLs,
        prefixArgs: ['agentapi'],
        displayPath: `${appLs} agentapi`,
      }
    }
  } else {
    const unixBin = join(homedir(), '.gemini', 'antigravity', 'bin', 'agentapi')
    if (existsSync(unixBin)) {
      return {
        file: unixBin,
        prefixArgs: [],
        displayPath: unixBin,
      }
    }
  }

  return null
}

export function resolveAntigravityAppDataDir(
  creds?: HostLsCredentials,
  env: NodeJS.ProcessEnv = process.env,
): string {
  for (const candidate of [creds?.appDataDir, env.ANTIGRAVITY_APP_DATA_DIR, env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR]) {
    if (candidate?.trim() && existsSync(candidate.trim())) {
      return resolve(candidate.trim())
    }
  }
  const execDataDir = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR?.trim()
  if (execDataDir) {
    for (let cur = resolve(execDataDir); cur !== dirname(cur); cur = dirname(cur)) {
      if (basename(cur) === 'sidecar_data') {
        return dirname(cur)
      }
    }
  }
  return join(homedir(), '.gemini', 'antigravity')
}

export function resolveTranscriptPath(appDataDir: string, conversationId: string): string | null {
  if (!/^[0-9a-f-]{8,64}$/i.test(conversationId.trim())) return null
  return join(appDataDir, 'brain', conversationId.trim(), '.system_generated', 'logs', 'transcript.jsonl')
}

export function readTranscriptSize(appDataDir: string, conversationId: string): number {
  const path = resolveTranscriptPath(appDataDir, conversationId)
  if (!path) return 0
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

export interface TranscriptFallbackInspection {
  calledBridgeReply: boolean
  waitingOnUserQuestion: boolean
  finalResponse?: string
}

export async function inspectTranscriptDelta(
  appDataDir: string,
  conversationId: string,
  baselineBytes: number,
  ticketId: string,
): Promise<TranscriptFallbackInspection> {
  const path = resolveTranscriptPath(appDataDir, conversationId)
  if (!path || !existsSync(path)) {
    return { calledBridgeReply: false, waitingOnUserQuestion: false }
  }
  let raw: Buffer
  try {
    raw = await readFile(path)
  } catch {
    return { calledBridgeReply: false, waitingOnUserQuestion: false }
  }
  if (raw.byteLength <= baselineBytes) {
    return { calledBridgeReply: false, waitingOnUserQuestion: false }
  }

  // Slice from baselineBytes (aligning to line boundary if baseline was mid-file).
  let sliceText = raw.subarray(Math.max(0, baselineBytes)).toString('utf8')
  if (baselineBytes > 0 && raw[baselineBytes - 1] !== 0x0a) {
    const nl = sliceText.indexOf('\n')
    sliceText = nl >= 0 ? sliceText.slice(nl + 1) : ''
  }

  let sawTicketInput = baselineBytes === 0
  let calledBridgeReply = false
  let waitingOnUserQuestion = false
  let latestFinalResponse: string | undefined

  for (const line of sliceText.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let step: Record<string, unknown>
    try {
      step = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }

    if (step.type === 'USER_INPUT' && typeof step.content === 'string') {
      if (step.content.includes(ticketId)) {
        sawTicketInput = true
        waitingOnUserQuestion = false
        latestFinalResponse = undefined
      }
      continue
    }
    if (!sawTicketInput) continue

    if (step.type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(step.tool_calls) ? (step.tool_calls as Array<{ name?: unknown; args?: Record<string, unknown> }>) : []
      if (toolCalls.length > 0) {
        for (const call of toolCalls) {
          const toolName = String(call?.name ?? '')
          const argsText = JSON.stringify(call?.args ?? {})
          if (toolName.includes('bridge_reply') || (toolName === 'call_mcp_tool' && argsText.includes('bridge_reply') && argsText.includes(ticketId))) {
            calledBridgeReply = true
          }
          if (toolName === 'ask_question') {
            waitingOnUserQuestion = true
          }
        }
      } else if (step.status === 'DONE' && typeof step.content === 'string' && step.content.trim()) {
        latestFinalResponse = step.content.trim()
      }
    }
  }

  return {
    calledBridgeReply,
    waitingOnUserQuestion,
    finalResponse: latestFinalResponse,
  }
}

export class DesktopAgentApi {
  private creds: HostLsCredentials
  private readonly env: NodeJS.ProcessEnv

  constructor(initialCreds?: HostLsCredentials, env: NodeJS.ProcessEnv = process.env) {
    this.env = env
    this.creds = {
      lsAddress: initialCreds?.lsAddress || env.ANTIGRAVITY_LS_ADDRESS,
      csrfToken: initialCreds?.csrfToken || env.ANTIGRAVITY_CSRF_TOKEN,
      appDataDir: initialCreds?.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR,
    }
  }

  updateCredentials(next: HostLsCredentials): void {
    if (next.lsAddress?.trim()) this.creds.lsAddress = next.lsAddress.trim()
    if (next.csrfToken?.trim()) this.creds.csrfToken = next.csrfToken.trim()
    if (next.appDataDir?.trim()) this.creds.appDataDir = next.appDataDir.trim()
  }

  get appDataDir(): string {
    return resolveAntigravityAppDataDir(this.creds, this.env)
  }

  get spec(): AgentApiExecutableSpec | null {
    return resolveAgentApiSpec(this.env)
  }

  get isAvailable(): boolean {
    return this.spec !== null && (
      Boolean(this.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) ||
      Boolean(this.creds.lsAddress) ||
      Boolean(this.env.ANTIGRAVITY_LS_ADDRESS)
    )
  }

  private buildEffectiveEnv(): NodeJS.ProcessEnv {
    return {
      ...this.env,
      ...(this.creds.lsAddress ? { ANTIGRAVITY_LS_ADDRESS: this.creds.lsAddress } : {}),
      ...(this.creds.csrfToken ? { ANTIGRAVITY_CSRF_TOKEN: this.creds.csrfToken } : {}),
    }
  }

  private async invokeAgentApi(subArgs: string[], signal?: AbortSignal, timeoutMs = 20_000): Promise<string> {
    const spec = this.spec
    if (!spec) {
      throw new BridgeError('未检测到 Antigravity Desktop agentapi')
    }
    const wrapped = wrapBatchIfNeeded(spec, subArgs)
    const { stdout } = await execFileAsync(wrapped.file, wrapped.args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: wrapped.windowsVerbatimArguments,
      signal,
      env: this.buildEffectiveEnv(),
    })
    return stdout.trim()
  }

  async dispatchQuestion(req: DesktopDispatchRequest): Promise<DesktopDispatchResult> {
    req.signal.throwIfAborted()
    const promptPayload = req.promptText.length <= MAX_INLINE_PROMPT_CHARS
      ? req.promptText
      : `${req.promptText.slice(0, 4_000)}\n\n[完整消息与上下文较长，请先用 read_file 读取完整问题文件：${req.bodyFile}]`

    if (req.targetConversationId) {
      const targetId = req.targetConversationId.trim()
      const baseline = readTranscriptSize(this.appDataDir, targetId)
      const sendUserArgs = [
        'send-message',
        '--as-user',
        ...(req.bot.model?.trim() ? [`--model=${req.bot.model.trim()}`] : []),
        targetId,
        promptPayload,
      ]
      try {
        await this.invokeAgentApi(sendUserArgs, req.signal)
        return {
          conversationId: targetId,
          createdNew: false,
          transcriptBaselineBytes: baseline,
        }
      } catch (error) {
        req.signal.throwIfAborted()
        const msg = error instanceof Error ? error.message : String(error)
        // If the previously bound Desktop conversation was deleted, seamlessly start a new one.
        if (/not found|unknown conversation|does not exist|no such conversation/i.test(msg)) {
          // Fall through to new-conversation below.
        } else if (/--as-user|only available to sidecars|permission/i.test(msg)) {
          // Non-sidecar fallback: try plain agent message wakeup on already-initialized conversation.
          try {
            await this.invokeAgentApi(['send-message', `--title=${req.title}`, targetId, promptPayload], req.signal)
            return {
              conversationId: targetId,
              createdNew: false,
              transcriptBaselineBytes: baseline,
            }
          } catch (innerErr) {
            const innerMsg = innerErr instanceof Error ? innerErr.message : String(innerErr)
            if (!/not found|unknown conversation|does not exist/i.test(innerMsg)) {
              throw new BridgeError(`向 Antigravity 桌面会话 (${targetId}) 投递消息失败：${innerMsg}`)
            }
          }
        } else {
          throw new BridgeError(`向 Antigravity 桌面会话 (${targetId}) 投递消息失败：${msg}`)
        }
      }
    }

    const createArgs = [
      'new-conversation',
      ...(req.bot.model?.trim() ? [`--model=${req.bot.model.trim()}`] : []),
      ...(req.bot.agent?.trim() ? [`--profile=${req.bot.agent.trim()}`] : []),
      `--title=${req.title}`,
      '--',
      promptPayload,
    ]
    const stdout = await this.invokeAgentApi(createArgs, req.signal)
    let conversationId = ''
    try {
      const parsed = JSON.parse(stdout) as { response?: { newConversation?: { conversationId?: string } }; conversationId?: string }
      conversationId = parsed?.response?.newConversation?.conversationId?.trim() || parsed?.conversationId?.trim() || ''
    } catch {
      // Fallback to UUID match if output included non-JSON text.
    }
    if (!conversationId) {
      const match = stdout.match(UUID_RE)
      if (match) conversationId = match[0]
    }
    if (!conversationId) {
      throw new BridgeError('Antigravity agentapi new-conversation 未返回会话 ID')
    }

    return {
      conversationId,
      createdNew: true,
      transcriptBaselineBytes: 0,
    }
  }

  private async callConversationService<T>(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T | null> {
    const addr = this.creds.lsAddress || this.env.ANTIGRAVITY_LS_ADDRESS
    const csrf = this.creds.csrfToken || this.env.ANTIGRAVITY_CSRF_TOKEN
    if (!addr || !csrf) return null
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 4_500)
    timer.unref?.()
    const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
    try {
      const resp = await fetch(`http://${addr}/product.v1.ConversationService/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify(body),
        signal: combined,
      })
      if (!resp.ok) return null
      return (await resp.json()) as T
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  async listDesktopConversations(limit = 35): Promise<DesktopConversationSummary[]> {
    const data = await this.callConversationService<{
      conversations?: Array<{
        id?: string
        annotations?: { title?: string; archived?: boolean }
        state?: { summary?: string; runState?: string; updateTime?: string }
      }>
    }>('ListConversations', { pageSize: limit, includeArchived: false })

    if (!Array.isArray(data?.conversations)) return []
    const items: DesktopConversationSummary[] = []
    for (const conv of data.conversations) {
      if (!conv?.id || conv.annotations?.archived) continue
      const rawTitle = conv.annotations?.title?.trim() || conv.state?.summary?.trim() || conv.id
      const cleanTitle = rawTitle.replace(/\s+/g, ' ').slice(0, 72)
      items.push({
        id: conv.id,
        title: cleanTitle,
        ...(conv.state?.runState ? { runState: conv.state.runState } : {}),
        ...(conv.state?.updateTime ? { updatedAt: conv.state.updateTime } : {}),
      })
    }
    return items
  }

  async isConversationWorking(conversationId: string, signal?: AbortSignal): Promise<boolean | null> {
    const data = await this.callConversationService<{
      conversation?: { state?: { runState?: string } }
    }>('GetConversation', { conversationId }, signal)
    const runState = data?.conversation?.state?.runState
    if (!runState) return null
    if (runState === 'RUN_STATE_RUNNING') return true
    if (runState === 'RUN_STATE_IDLE') return false
    return null
  }
}
