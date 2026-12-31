import { resolve } from 'node:path'
import { LocalAgyCli } from './agy-cli.ts'
import { BridgeIpcClient, LocalBridgeDaemon } from './daemon.ts'
import { SecureDataStore, resolveDefaultBridgeDataDir } from './secure-store.ts'
import { BridgeError, isValidBotToken, parseBridgeConfig } from './settings.ts'
import { PLUGIN_VERSION, type BuildIdentity } from './types.ts'

declare const __PURESOFT_BUILD_HASH__: string | undefined
declare const __PURESOFT_BUILD_TIME__: number | undefined

export interface BridgeCliArgs {
  check: boolean
  dataDir: string
}

export function parseBridgeCliArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): BridgeCliArgs {
  let check = false
  let dataDir = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check') check = true
    else if (arg === '--daemon') { /* default mode */ }
    else if (arg === '--data-dir' && argv[i + 1]) dataDir = argv[++i]
    else if (arg.startsWith('--data-dir=')) dataDir = arg.slice('--data-dir='.length)
  }
  const resolved = dataDir && !/\$\{[^}]+\}/.test(dataDir)
    ? resolve(dataDir)
    : resolveDefaultBridgeDataDir(env)
  return { check, dataDir: resolved }
}

export function resolveBuildIdentity(): BuildIdentity {
  const injectedHash = typeof __PURESOFT_BUILD_HASH__ === 'string' && __PURESOFT_BUILD_HASH__.trim()
    ? __PURESOFT_BUILD_HASH__.trim()
    : 'dev'
  const injectedTime = typeof __PURESOFT_BUILD_TIME__ === 'number' && Number.isFinite(__PURESOFT_BUILD_TIME__)
    ? __PURESOFT_BUILD_TIME__
    : 0
  const envVersion = process.env.PURESOFT_BRIDGE_BUILD_VERSION?.trim()
  const envHash = process.env.PURESOFT_BRIDGE_BUILD_HASH?.trim()
  const envTime = process.env.PURESOFT_BRIDGE_BUILD_TIME ? Number(process.env.PURESOFT_BRIDGE_BUILD_TIME) : NaN
  return {
    buildVersion: envVersion || PLUGIN_VERSION,
    buildHash: envHash || injectedHash,
    buildTime: Number.isFinite(envTime) ? envTime : injectedTime,
  }
}

function logJsonLine(line: string): void {
  process.stdout.write(line + '\n')
}

async function runHealthCheck(dataDir: string): Promise<void> {
  const store = new SecureDataStore({ dataDir })
  const rawConfig = await store.config.readRaw()
  const parsed = parseBridgeConfig(rawConfig, false)
  const secrets = await store.secrets.getAll()

  for (const bot of parsed.config.botMappings) {
    const tok = secrets[`botToken:${bot.id}`] ?? secrets[bot.id]
    if (tok && !isValidBotToken(tok.trim())) {
      throw new BridgeError(`Bot「${bot.id}」保存的 Token 格式无效`)
    }
  }

  const cli = new LocalAgyCli(parsed.config.agyCli)
  const probe = await cli.probe()
  if (!probe.available) {
    throw new BridgeError(probe.detail)
  }

  logJsonLine(JSON.stringify({
    time: new Date().toISOString(),
    level: 'info',
    message: `配置、密钥存储与 Antigravity CLI (${cli.executable}) 检查通过`,
    dataDir,
    botCount: parsed.config.botMappings.length,
  }))
}

async function runDaemon(dataDir: string, buildIdentity: BuildIdentity): Promise<void> {
  const store = new SecureDataStore({ dataDir })

  let exiting = false
  const daemon = new LocalBridgeDaemon({
    store,
    buildIdentity,
    onStderrLog: logJsonLine,
    onShutdown: () => {
      if (exiting) return
      exiting = true
      process.exit(0)
    },
  })

  try {
    await daemon.start()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EADDRINUSE') {
      // Another daemon instance (e.g. spawned by panel before Sidecar, or vice versa) already owns the pipe.
      // Connect briefly via BridgeIpcClient so an upgraded build triggers hot-upgrade if needed, then stay passive.
      const upgrader = new BridgeIpcClient({
        dataDir,
        buildIdentity,
        daemonScriptPath: process.argv[1],
      })
      await upgrader.getSnapshot().catch(() => {})
      await upgrader.close()
      // Keep process parked quietly if running under Antigravity's `restart_policy: "always"` Sidecar supervisor
      // so Antigravity does not tight-loop respawning while the active daemon is alive.
      const keepAlive = setInterval(() => {
        // Periodically try taking over if the previous owner exited.
        void daemon.start().then(() => clearInterval(keepAlive)).catch(() => {})
      }, 15_000)
      for (const sig of ['SIGINT', 'SIGTERM'] as const) {
        process.on(sig, () => {
          clearInterval(keepAlive)
          process.exit(0)
        })
      }
      return
    }
    throw error
  }

  // Keep event loop alive even when 0 bots are configured yet.
  const keepAlive = setInterval(() => {}, 24 * 60 * 60 * 1000)

  if (process.platform !== 'win32') {
    process.on('SIGHUP', () => {
      if (exiting) return
      void daemon.directBackend.reload().catch(err => {
        daemon.directBackend.recordLog(`SIGHUP 重载失败：${err instanceof Error ? err.message : String(err)}`, true)
      })
    })
  }

  const shutdown = () => {
    if (exiting) return
    exiting = true
    clearInterval(keepAlive)
    void daemon.close('signal').finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

async function main(): Promise<void> {
  if (process.platform !== 'win32') {
    try { process.umask(0o077) } catch { /* ignore */ }
  }
  const args = parseBridgeCliArgs(process.argv.slice(2))
  if (args.check) {
    await runHealthCheck(args.dataDir)
    return
  }
  await runDaemon(args.dataDir, resolveBuildIdentity())
}

void main().catch(error => {
  process.stderr.write(JSON.stringify({
    time: new Date().toISOString(),
    level: 'error',
    message: error instanceof Error ? error.message : String(error),
  }) + '\n')
  process.exit(1)
})
