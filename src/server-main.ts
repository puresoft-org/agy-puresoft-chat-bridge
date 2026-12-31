import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { resolveBuildIdentity } from './bridge-main.ts'
import { BridgeIpcClient, DirectBridgeBackend } from './daemon.ts'
import { McpBridgeServer, serializeJsonRpcLine } from './mcp-server.ts'
import { SecureDataStore, resolveDefaultBridgeDataDir } from './secure-store.ts'

interface ServerArgs {
  direct: boolean
  dataDir: string
}

function parseServerArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ServerArgs {
  let direct = env.PURESOFT_DIRECT_MODE === '1'
  let dataDir = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--direct') direct = true
    else if (arg === '--data-dir' && argv[i + 1]) dataDir = argv[++i]
    else if (arg.startsWith('--data-dir=')) dataDir = arg.slice('--data-dir='.length)
  }
  const resolved = dataDir && !/\$\{[^}]+\}/.test(dataDir)
    ? resolve(dataDir)
    : resolveDefaultBridgeDataDir(env)
  return { direct, dataDir: resolved }
}

function logStderr(message: string): void {
  process.stderr.write(`[puresoft-chat-agy-bridge] ${message}\n`)
}

async function main(): Promise<void> {
  const args = parseServerArgs(process.argv.slice(2))
  const buildIdentity = resolveBuildIdentity()
  const scriptPath = fileURLToPath(import.meta.url)
  const bundleDir = dirname(scriptPath)
  const htmlPath = join(bundleDir, 'app.html')
  const daemonScriptPath = scriptPath.endsWith('.ts')
    ? join(bundleDir, 'bridge-main.ts')
    : join(bundleDir, 'bridge.js')
  const daemonExecArgv = daemonScriptPath.endsWith('.ts')
    ? process.execArgv.filter(a => a.includes('transform-types') || a.includes('disable-warning'))
    : []

  let cachedHtml: string | undefined
  const loadAppHtml = async () => {
    if (cachedHtml === undefined) {
      cachedHtml = await readFile(htmlPath, 'utf8')
    }
    return cachedHtml
  }

  const writeMessage = (payload: Parameters<typeof serializeJsonRpcLine>[0]) => {
    process.stdout.write(serializeJsonRpcLine(payload))
  }

  const backend = args.direct
    ? new DirectBridgeBackend({
        store: new SecureDataStore({ dataDir: args.dataDir, log: logStderr }),
        buildIdentity,
        mode: 'direct',
      })
    : new BridgeIpcClient({
        dataDir: args.dataDir,
        buildIdentity,
        daemonScriptPath,
        daemonExecArgv,
      })

  const server = new McpBridgeServer({
    backend,
    loadAppHtml,
    sendNotification: writeMessage,
  })

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let pending = 0
  let stdinClosed = false
  let exiting = false

  const maybeExit = async () => {
    if (exiting || !stdinClosed || pending > 0) return
    exiting = true
    await server.close().catch(() => {})
    process.stdout.write('', () => process.exit(0))
  }

  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    pending++
    void server.handleMessage(parsed)
      .then(res => { if (res) writeMessage(res) })
      .catch(err => logStderr('unhandled request error: ' + String(err)))
      .finally(() => {
        pending--
        void maybeExit()
      })
  })

  rl.on('close', () => {
    stdinClosed = true
    server.abortWaiters()
    void maybeExit()
  })

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (exiting) return
      exiting = true
      server.abortWaiters()
      void server.close().finally(() => process.exit(0))
    })
  }
}

void main().catch(err => {
  logStderr('fatal startup error: ' + String(err))
  process.exit(1)
})
