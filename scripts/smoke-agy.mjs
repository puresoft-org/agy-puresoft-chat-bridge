import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bundleServerPath = join(rootDir, 'bundle', 'server.js')
const bundleBridgePath = join(rootDir, 'bundle', 'bridge.js')

function resolveAgyBin() {
  if (process.env.AGY_CLI) return process.env.AGY_CLI
  if (process.platform === 'win32') {
    const localBin = join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe')
    if (existsSync(localBin)) return localBin
  }
  return 'agy'
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

async function shutdownDaemon(dataDir) {
  try {
    const meta = JSON.parse(await readFile(join(dataDir, 'daemon.json'), 'utf8'))
    if (!isProcessAlive(meta.pid)) return
    await new Promise(resolveFn => {
      const sock = net.connect(meta.pipePath)
      const timer = setTimeout(() => { sock.destroy(); resolveFn() }, 2000)
      sock.once('connect', () => {
        sock.write(JSON.stringify({ type: 'req', id: 1, method: 'daemon.auth', params: { token: meta.token } }) + '\n')
        sock.write(JSON.stringify({ type: 'req', id: 2, method: 'daemon.shutdown', params: { reason: 'smoke-cleanup' } }) + '\n')
      })
      sock.on('close', () => { clearTimeout(timer); resolveFn() })
      sock.on('error', () => { clearTimeout(timer); resolveFn() })
    })
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && isProcessAlive(meta.pid)) {
      await new Promise(r => setTimeout(r, 40))
    }
  } catch {
    // Already exited.
  }
}

function wsFrame(socket, event, data) {
  const bytes = Buffer.from(JSON.stringify({ event, data }))
  const header = bytes.length < 126
    ? Buffer.from([0x81, bytes.length])
    : Buffer.from([0x81, 126, bytes.length >> 8, bytes.length & 255])
  socket.write(Buffer.concat([header, bytes]))
}

async function main() {
  for (const file of [
    'plugin.json',
    'mcp_config.json',
    'assets/logo.svg',
    'skills/puresoft-chat-bridge/SKILL.md',
    'sidecars/bot-bridge/sidecar.json',
    'sidecars/bot-bridge/main.mjs',
    'bundle/bridge.js',
    'bundle/server.js',
    'bundle/app.html',
  ]) {
    if (!existsSync(join(rootDir, file))) {
      throw new Error(`Missing ${file}; run "npm run build" first.`)
    }
  }

  console.log('1. Validating plugin directory (including Sidecar + MCP + Skill) with `agy plugin validate --strict --json`...')
  const agyBin = resolveAgyBin()
  const { stdout } = await execFileAsync(agyBin, ['plugin', 'validate', '--strict', '--json', rootDir], {
    windowsHide: true,
    timeout: 30_000,
  })
  const report = JSON.parse(stdout.trim())
  const badFindings = (report.findings || []).filter(f => f.severity === 'error' || f.severity === 'warning')
  if (badFindings.length > 0) {
    throw new Error('agy plugin validate --strict reported errors/warnings: ' + JSON.stringify(badFindings, null, 2))
  }
  console.log(`   validate OK (errors: 0, warnings: 0, notes: ${(report.findings || []).length})`)

  console.log('2. Running `bundle/bridge.js --check` health check against real local `agy` CLI...')
  const dataDir = await mkdtemp(join(tmpdir(), 'puresoft-agy-bridge-smoke-'))
  try {
    const checkOut = await execFileAsync(process.execPath, [bundleBridgePath, '--check', '--data-dir', dataDir], {
      windowsHide: true,
      timeout: 15_000,
    })
    const checkJson = JSON.parse(checkOut.stdout.trim())
    assert.equal(checkJson.level, 'info')
    console.log('   --check OK:', checkJson.message)

    console.log('3. End-to-end Sidecar + MCP Server + Puresoft /bot/ws + stream-json Agent round-trip...')
    // Create a cross-platform mock `agy` CLI wrapper (.cmd on Windows, .sh on POSIX) so we verify full E2E streaming without spending model quota.
    const fakeCliJs = join(dataDir, 'fake-agy.mjs')
    await writeFile(fakeCliJs, [
      "import { createInterface } from 'node:readline'",
      "if (process.argv.includes('--help')) { console.log('mock agy'); process.exit(0) }",
      "const convIdx = process.argv.indexOf('--conversation')",
      "const convId = convIdx !== -1 ? process.argv[convIdx + 1] : 'conv-e2e-1'",
      "const rl = createInterface({ input: process.stdin })",
      "for await (const line of rl) {",
      "  if (!line.trim()) continue",
      "  const req = JSON.parse(line)",
      "  console.log(JSON.stringify({ event: 'init', conversation_id: convId, init: { cwd: process.cwd() } }))",
      "  console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '你好，这是来自 ' } }))",
      "  await new Promise(r => setTimeout(r, 40))",
      "  const text = '你好，这是来自 Antigravity Sidecar 的流式回复（续接=' + (convIdx !== -1) + '）'",
      "  console.log(JSON.stringify({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: text } }))",
      "  process.exit(0)",
      "}",
    ].join('\n'), 'utf8')

    let fakeCliCmd = fakeCliJs
    if (process.platform === 'win32') {
      fakeCliCmd = join(dataDir, 'fake-agy.cmd')
      await writeFile(fakeCliCmd, `@echo off\r\n"${process.execPath}" "${fakeCliJs}" %*\r\n`, 'utf8')
    } else {
      fakeCliCmd = join(dataDir, 'fake-agy.sh')
      await writeFile(fakeCliCmd, `#!/bin/sh\nexec "${process.execPath}" "${fakeCliJs}" "$@"\n`, { mode: 0o755 })
    }

    // Spin up mock Puresoft Bot WS/REST server
    const botSockets = new Map()
    const postedMessages = []
    const patchedMessages = []
    let serverUrl = ''
    const mockPuresoft = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      res.setHeader('content-type', 'application/json')
      if (req.method === 'POST' && req.url === '/bot/v1/conversations/room1/typing') {
        res.end('{}')
        return
      }
      if (req.method === 'POST' && req.url === '/bot/v1/conversations/room1/messages') {
        const msg = { id: 'bmsg-' + (postedMessages.length + 1), ...body }
        postedMessages.push(msg)
        res.end(JSON.stringify({ message: msg }))
        return
      }
      if (req.method === 'PATCH' && req.url?.startsWith('/bot/v1/conversations/room1/messages/')) {
        patchedMessages.push(body)
        res.end(JSON.stringify({ message: { id: 'bmsg-1', ...body } }))
        return
      }
      res.writeHead(404).end('{}')
    })
    mockPuresoft.on('upgrade', (req, socket) => {
      const tok = new URL(req.url, serverUrl).searchParams.get('token')
      const accept = createHash('sha1')
        .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      botSockets.set(tok, socket)
      socket.on('error', () => socket.destroy())
      wsFrame(socket, 'bot.ready', { bot: { id: 'b1', user_id: 'u_bot', username: 'agy_helper' } })
    })
    mockPuresoft.listen(0, '127.0.0.1')
    await once(mockPuresoft, 'listening')
    serverUrl = `http://127.0.0.1:${mockPuresoft.address().port}`

    // Launch Sidecar via `sidecars/bot-bridge/main.mjs` (exact path Antigravity App runs!)
    const sidecarChild = spawn(process.execPath, [join(rootDir, 'sidecars', 'bot-bridge', 'main.mjs'), '--data-dir', dataDir], {
      cwd: join(rootDir, 'sidecars', 'bot-bridge'),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    // Connect MCP server (`bundle/server.js`) talking over IPC to the running Sidecar!
    const mcpChild = spawn(process.execPath, [bundleServerPath, '--data-dir', dataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const rl = createInterface({ input: mcpChild.stdout })
    const pending = new Map()
    let nextId = 1
    rl.on('line', line => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const fn = pending.get(msg.id)
        pending.delete(msg.id)
        fn(msg)
      }
    })
    const mcpCall = (method, params = {}) => {
      const id = nextId++
      return new Promise((resolveFn, rejectFn) => {
        const timer = setTimeout(() => rejectFn(new Error(`Timeout: ${method}`)), 12_000)
        pending.set(id, msg => { clearTimeout(timer); resolveFn(msg) })
        mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    }

    try {
      await mcpCall('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {
          extensions: {
            'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
            'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] },
          },
        },
      })

      // Configure Bot mapping + token through the MCP server -> live hot-reload on Sidecar!
      await mcpCall('tools/call', {
        name: 'bridge_saveConfig',
        arguments: {
          serverUrl,
          allowedUsernames: 'young',
          allowAllGroupMembers: false,
          agyCli: fakeCliCmd,
          botMappings: [{ id: 'helper', name: 'AGY 助手', defaultMode: 'dedicated', streamReplies: true }],
        },
      })
      await mcpCall('tools/call', {
        name: 'bridge_saveToken',
        arguments: { botId: 'helper', token: 'psb_smoke_token_abc' },
      })

      const deadline = Date.now() + 5000
      while (Date.now() < deadline && !botSockets.has('psb_smoke_token_abc')) {
        await new Promise(r => setTimeout(r, 40))
      }
      assert.ok(botSockets.has('psb_smoke_token_abc'), 'Sidecar failed to connect Bot WebSocket after hot-reload')

      // Deliver 1st mention -> creates conversation `conv-e2e-1` (`续接=false`) with streaming bubble -> final edit
      wsFrame(botSockets.get('psb_smoke_token_abc'), 'message.received', {
        conversation: { id: 'room1', type: 'group', title: '研发群' },
        mentioned: true,
        message: {
          id: 'm1', conversation_id: 'room1', seq: 1, status: 'normal',
          content: '@agy_helper 你好', created_at: '2026-12-31T10:00:00Z',
          sender_id: 'u_young', sender: { id: 'u_young', username: 'young', display_name: 'Young', type: 'human' },
          type: 'text', media: [],
        },
      })

      while (Date.now() < deadline && !patchedMessages.some(m => m.status === 'normal')) {
        await new Promise(r => setTimeout(r, 40))
      }
      assert.ok(postedMessages.some(m => m.status === 'streaming'), 'Expected initial streaming message bubble')
      assert.ok(patchedMessages.some(m => m.status === 'normal' && String(m.content).includes('续接=false')))

      // Deliver 2nd mention -> resumes saved `conv-e2e-1` (`续接=true`)!
      const prevPatchedCount = patchedMessages.length
      wsFrame(botSockets.get('psb_smoke_token_abc'), 'message.received', {
        conversation: { id: 'room1', type: 'group', title: '研发群' },
        mentioned: true,
        message: {
          id: 'm2', conversation_id: 'room1', seq: 2, status: 'normal',
          content: '@agy_helper 第二轮问题', created_at: '2026-12-31T10:00:05Z',
          sender_id: 'u_young', sender: { id: 'u_young', username: 'young', display_name: 'Young', type: 'human' },
          type: 'text', media: [],
        },
      })

      const deadline2 = Date.now() + 5000
      while (Date.now() < deadline2 && !patchedMessages.slice(prevPatchedCount).some(m => m.status === 'normal')) {
        await new Promise(r => setTimeout(r, 40))
      }
      assert.ok(
        patchedMessages.slice(prevPatchedCount).some(m => m.status === 'normal' && String(m.content).includes('续接=true')),
        'Expected 2nd message in dedicated room to resume bound Antigravity conversation_id',
      )
      console.log('   Sidecar E2E streaming + conversation continuation OK!')
    } finally {
      rl.close()
      mcpChild.stdin.end()
      if (mcpChild.exitCode === null) mcpChild.kill()
      await shutdownDaemon(dataDir)
      if (sidecarChild.exitCode === null) sidecarChild.kill()
      for (const s of botSockets.values()) s.destroy()
      mockPuresoft.close()
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }

  console.log('AGY BOT BRIDGE SMOKE & STRICT VALIDATION PASSED')
}

main().catch(err => {
  console.error('SMOKE TEST FAILED:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
