import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { BridgeError } from './settings.ts'
import type { BotMapping } from './types.ts'

const execFileAsync = promisify(execFile)

export interface AgyTurnRequest {
  bot: BotMapping
  promptText: string
  questionDir: string
  conversationId?: string
  trusted: boolean
  signal: AbortSignal
  timeoutMs?: number
  onConversationId?: (conversationId: string) => void
  onTextDelta?: (delta: string, accumulated: string) => void
}

export interface AgyTurnResult {
  conversationId: string
  response: string
  durationSeconds?: number
}

export interface AgyCliRunner {
  readonly executable: string
  probe(): Promise<{ available: boolean; detail: string }>
  runTurn(request: AgyTurnRequest): Promise<AgyTurnResult>
}

export function resolveAgyExecutable(configured?: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = configured?.trim() || env.AGY_CLI_COMMAND?.trim() || env.AGY_CLI?.trim()
  if (explicit) {
    return explicit.startsWith('~/') ? resolve(homedir(), explicit.slice(2)) : explicit
  }
  if (process.platform === 'win32') {
    const winLocal = join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
    if (existsSync(winLocal)) return winLocal
  } else if (process.platform === 'darwin') {
    const macLocal = join(homedir(), '.local', 'bin', 'agy')
    if (existsSync(macLocal)) return macLocal
  } else {
    const linuxLocal = join(homedir(), '.local', 'bin', 'agy')
    if (existsSync(linuxLocal)) return linuxLocal
  }
  return 'agy'
}

export function buildAgyCliArgs(request: Pick<AgyTurnRequest, 'bot' | 'conversationId' | 'questionDir' | 'trusted'>): string[] {
  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--disable-slash-commands',
  ]

  if (request.conversationId) {
    args.push('--conversation', request.conversationId)
  }
  if (request.bot.agent?.trim()) {
    args.push('--agent', request.bot.agent.trim())
  }
  if (request.bot.model?.trim()) {
    args.push('--model', request.bot.model.trim())
  }
  if (request.bot.effort?.trim()) {
    args.push('--effort', request.bot.effort.trim())
  }

  // Non-admin group members (`allowAllGroupMembers` Q&A) always run sandboxed with default permissions,
  // even when the Bot mapping enables auto/skip-permissions for whitelisted admins.
  if (!request.trusted) {
    args.push('--sandbox')
  } else {
    const perm = request.bot.permissionMode ?? 'default'
    if (perm === 'accept-edits') {
      args.push('--mode', 'accept-edits')
    } else if (perm === 'auto') {
      args.push('--mode', 'auto')
    } else if (perm === 'skip-permissions') {
      args.push('--dangerously-skip-permissions')
    }
  }

  args.push('--add-dir', request.questionDir)
  if (request.bot.workspace?.trim()) {
    args.push('--add-dir', request.bot.workspace.trim())
  } else if (request.trusted) {
    args.push('--add-dir', resolveDefaultBotWorkspace())
  }

  return args
}

export function resolveDefaultBotWorkspace(): string {
  const scratch = join(homedir(), '.gemini', 'antigravity', 'scratch')
  try {
    mkdirSync(scratch, { recursive: true })
    return scratch
  } catch {
    return homedir()
  }
}

function classifyCliFailure(rawError: string, stderr: string): { message: string; missingConversation: boolean } {
  const combined = `${rawError}\n${stderr}`.trim()
  if (/authentication required|not logged in|please sign in|agy login/i.test(combined)) {
    return {
      message: 'Antigravity CLI 未登录或凭据已过期，请先在终端运行 agy login',
      missingConversation: false,
    }
  }
  if (/conversation.*not found|no such conversation|unknown conversation|failed to load conversation/i.test(combined)) {
    return {
      message: '原绑定的 Antigravity 会话不存在',
      missingConversation: true,
    }
  }
  if (/invalid model selection|is not recognized as a known model/i.test(combined)) {
    return {
      message: 'Bot 映射配置的模型名称无效，请使用 agy models 检查可用模型',
      missingConversation: false,
    }
  }
  if (/agent.*not found|unknown agent/i.test(combined)) {
    return {
      message: 'Bot 映射配置的自定义 Agent 不存在，请使用 agy agents 检查可用 Agent',
      missingConversation: false,
    }
  }
  return {
    message: 'Antigravity CLI 执行失败，请检查桥接日志、登录状态与工作区配置',
    missingConversation: false,
  }
}

function quoteCmdArg(arg: string): string {
  if (!/[\s"&|<>^()]/.test(arg)) return arg
  return `"${arg.replace(/"/g, '""')}"`
}

function resolveWindowsSpawnSpec(
  bin: string,
  args: string[],
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    const commandLine = [quoteCmdArg(bin), ...args.map(quoteCmdArg)].join(' ')
    return {
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      windowsVerbatimArguments: true,
    }
  }
  return { file: bin, args }
}

export class LocalAgyCli implements AgyCliRunner {
  readonly executable: string

  constructor(configuredPath?: string, private readonly env: NodeJS.ProcessEnv = process.env) {
    this.executable = resolveAgyExecutable(configuredPath, env)
  }

  async probe(): Promise<{ available: boolean; detail: string }> {
    try {
      const spec = resolveWindowsSpawnSpec(this.executable, ['--help'])
      await execFileAsync(spec.file, spec.args, {
        timeout: 6_000,
        maxBuffer: 512 * 1024,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        env: this.env,
      })
      return { available: true, detail: this.executable }
    } catch (error) {
      return {
        available: false,
        detail: `无法执行 ${this.executable}: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  async runTurn(request: AgyTurnRequest): Promise<AgyTurnResult> {
    try {
      return await this.executeOnce(request)
    } catch (error) {
      const missingConv = (error as { missingConversation?: boolean })?.missingConversation === true
      if (missingConv && request.conversationId && !request.signal.aborted) {
        // Recover seamlessly if the user deleted the previously bound conversation in Antigravity.
        return await this.executeOnce({ ...request, conversationId: undefined })
      }
      throw error
    }
  }

  private executeOnce(request: AgyTurnRequest): Promise<AgyTurnResult> {
    request.signal.throwIfAborted()
    const rawArgs = buildAgyCliArgs(request)
    const spec = resolveWindowsSpawnSpec(this.executable, rawArgs)
    const workspaceDir = request.bot.workspace?.trim()
    const cwd = workspaceDir && existsSync(workspaceDir) ? workspaceDir : resolveDefaultBotWorkspace()
    const timeoutMs = request.timeoutMs ?? 30 * 60_000

    return new Promise<AgyTurnResult>((resolveFn, rejectFn) => {
      let settled = false
      let conversationId = request.conversationId ?? ''
      let streamedText = ''
      let terminalResult: { status?: string; response?: string; error?: string; conversation_id?: string; duration_seconds?: number } | undefined
      let stderr = ''

      const child = spawn(spec.file, spec.args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        env: this.env,
      })

      const killChild = () => {
        if (child.exitCode === null && !child.killed) {
          try { child.kill() } catch { /* ignore */ }
        }
      }

      const timer = timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return
            settled = true
            killChild()
            rejectFn(new BridgeError('等待 Antigravity 回复已超时'))
          }, timeoutMs)
        : undefined
      timer?.unref?.()

      const onAbort = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        killChild()
        rejectFn(request.signal.reason instanceof Error ? request.signal.reason : new Error('Aborted'))
      }
      request.signal.addEventListener('abort', onAbort, { once: true })

      const cleanup = () => {
        if (timer) clearTimeout(timer)
        request.signal.removeEventListener('abort', onAbort)
      }

      child.stderr.on('data', chunk => {
        if (stderr.length < 16 * 1024) {
          stderr += chunk.toString('utf8')
        }
      })

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
      rl.on('line', line => {
        const trimmed = line.trim()
        if (!trimmed) return
        let eventObj: Record<string, unknown>
        try {
          eventObj = JSON.parse(trimmed) as Record<string, unknown>
        } catch {
          return
        }

        const eventType = eventObj.event
        if (eventType === 'init') {
          if (typeof eventObj.conversation_id === 'string' && eventObj.conversation_id) {
            conversationId = eventObj.conversation_id
            request.onConversationId?.(conversationId)
          }
          return
        }

        if (eventType === 'step_update' && eventObj.step_update && typeof eventObj.step_update === 'object') {
          const step = eventObj.step_update as Record<string, unknown>
          if (!conversationId && typeof step.conversation_id === 'string' && step.conversation_id) {
            conversationId = step.conversation_id
            request.onConversationId?.(conversationId)
          }
          if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
            streamedText += step.text_delta
            request.onTextDelta?.(step.text_delta, streamedText)
          }
          return
        }

        if (eventType === 'result' && eventObj.result && typeof eventObj.result === 'object') {
          const res = eventObj.result as Record<string, unknown>
          if (typeof res.conversation_id === 'string' && res.conversation_id) {
            conversationId = res.conversation_id
            request.onConversationId?.(conversationId)
          }
          terminalResult = {
            status: typeof res.status === 'string' ? res.status : undefined,
            response: typeof res.response === 'string' ? res.response : undefined,
            error: typeof res.error === 'string' ? res.error : undefined,
            conversation_id: typeof res.conversation_id === 'string' ? res.conversation_id : undefined,
            duration_seconds: typeof res.duration_seconds === 'number' ? res.duration_seconds : undefined,
          }
        }
      })

      child.on('error', err => {
        if (settled) return
        settled = true
        rl.close()
        cleanup()
        rejectFn(new BridgeError(`无法启动 Antigravity CLI (${this.executable}): ${err.message}`))
      })

      child.on('close', code => {
        rl.close()
        if (settled) return
        settled = true
        cleanup()

        if (terminalResult?.status && terminalResult.status !== 'SUCCESS') {
          const classified = classifyCliFailure(terminalResult.error ?? '', stderr)
          const err = new BridgeError(classified.message) as BridgeError & { missingConversation?: boolean }
          err.missingConversation = classified.missingConversation
          rejectFn(err)
          return
        }

        if (code !== 0 && !terminalResult) {
          const classified = classifyCliFailure('', stderr)
          const err = new BridgeError(classified.message) as BridgeError & { missingConversation?: boolean }
          err.missingConversation = classified.missingConversation
          rejectFn(err)
          return
        }

        const finalText = terminalResult?.response ?? streamedText
        resolveFn({
          conversationId,
          response: finalText,
          durationSeconds: terminalResult?.duration_seconds,
        })
      })

      try {
        const userPayload = JSON.stringify({
          event: 'user',
          message: { content: request.promptText },
        }) + '\n'
        child.stdin.on('error', () => {})
        child.stdin.end(userPayload, 'utf8')
      } catch (error) {
        if (!settled) {
          settled = true
          cleanup()
          killChild()
          rejectFn(new BridgeError(`向 Antigravity CLI 发送输入失败: ${error instanceof Error ? error.message : String(error)}`))
        }
      }
    })
  }
}
