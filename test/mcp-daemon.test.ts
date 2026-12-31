import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { BridgeIpcClient, DirectBridgeBackend, LocalBridgeDaemon } from '../src/daemon.ts'
import { McpBridgeServer } from '../src/mcp-server.ts'
import { SecureDataStore } from '../src/secure-store.ts'
import {
  AGY_UI_EXTENSION_ID,
  BRIDGE_REPLY_TOOL,
  BRIDGE_STATUS_TOOL,
  GET_SNAPSHOT_TOOL,
  MCP_APPS_EXTENSION_ID,
  OPEN_BRIDGE_TOOL,
  PANEL_TITLE,
  POLL_EVENTS_TOOL,
  SAVE_CONFIG_TOOL,
  SAVE_TOKEN_TOOL,
  UI_RESOURCE_MIME,
  type BridgePollResult,
  type BridgeSnapshot,
  type JsonRpcNotification,
  type JsonRpcSuccess,
} from '../src/types.ts'

test('McpBridgeServer exposes open_bridge + bridge_status + app-only tools to UI clients and hides app-only tools on CLI clients', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'puresoft-agy-bridge-mcp-'))
  const notifications: JsonRpcNotification[] = []
  const store = new SecureDataStore({ dataDir: dir, cipher: false, hardenAcl: async () => {} })
  const backend = new DirectBridgeBackend({
    store,
    createCliRunner: () => ({
      executable: 'mock-agy',
      probe: async () => ({ available: true, detail: 'mock-agy' }),
      runTurn: async () => ({ conversationId: 'c1', response: 'ok' }),
    }),
  })
  const server = new McpBridgeServer({
    backend,
    loadAppHtml: () => '<!doctype html><html><body>bridge-panel</body></html>',
    sendNotification(note) { notifications.push(note) },
  })

  try {
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {
          extensions: {
            [MCP_APPS_EXTENSION_ID]: { mimeTypes: [UI_RESOURCE_MIME] },
            [AGY_UI_EXTENSION_ID]: { entrypoints: ['aux_pane', 'global'] },
          },
        },
      },
    })

    const uiToolsRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as JsonRpcSuccess
    const uiTools = (uiToolsRes.result as {
      tools: Array<{
        name: string
        title?: string
        _meta?: {
          ui?: { visibility?: string[] }
          [AGY_UI_EXTENSION_ID]?: { entrypoints?: Array<{ type: string; title?: string }> }
        }
      }>
    }).tools
    const openBridge = uiTools.find(t => t.name === OPEN_BRIDGE_TOOL)
    assert.ok(openBridge)
    assert.equal(openBridge.title, PANEL_TITLE)
    assert.equal(openBridge._meta?.[AGY_UI_EXTENSION_ID]?.entrypoints?.[0]?.title, 'Puresoft Bot')
    assert.ok(uiTools.some(t => t.name === BRIDGE_STATUS_TOOL))
    assert.ok(uiTools.some(t => t.name === BRIDGE_REPLY_TOOL))
    const appOnly = uiTools.filter(t => ![OPEN_BRIDGE_TOOL, BRIDGE_STATUS_TOOL, BRIDGE_REPLY_TOOL].includes(t.name))
    assert.equal(appOnly.length, 7)
    for (const t of appOnly) {
      assert.deepEqual(t._meta?.ui?.visibility, ['app'])
    }

    // Long-poll wakes immediately when config changes
    const pollPromise = server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: POLL_EVENTS_TOOL, arguments: { afterSeq: 9999, epoch: 'wrong', waitMs: 3000 } },
    }) as Promise<JsonRpcSuccess>
    const pollImmediate = JSON.parse(((await pollPromise).result as { content: Array<{ text: string }> }).content[0].text).data as BridgePollResult
    assert.equal(pollImmediate.reset, true)

    await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: SAVE_CONFIG_TOOL,
        arguments: {
          allowedUsernames: 'young',
          panelTitle: '大力 4 号 Bot',
          botMappings: [{ id: 'b1', name: '测试 Bot', defaultMode: 'home' }],
        },
      },
    })

    assert.ok(notifications.some(n => n.method === 'notifications/tools/list_changed'))
    const renamedToolsRes = await server.handleMessage({ jsonrpc: '2.0', id: 41, method: 'tools/list' }) as JsonRpcSuccess
    const renamedOpen = ((renamedToolsRes.result as {
      tools: Array<{ name: string; title?: string; _meta?: { [AGY_UI_EXTENSION_ID]?: { entrypoints?: Array<{ title?: string }> } } }>
    }).tools).find(t => t.name === OPEN_BRIDGE_TOOL)
    assert.equal(renamedOpen?.title, '大力 4 号 Bot')
    assert.equal(renamedOpen?._meta?.[AGY_UI_EXTENSION_ID]?.entrypoints?.[0]?.title, '大力 4 号 Bot')
    assert.equal(renamedOpen?._meta?.[AGY_UI_EXTENSION_ID]?.entrypoints?.[1]?.title, '大力 4 号 Bot')

    const statusRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: BRIDGE_STATUS_TOOL, arguments: {} },
    }) as JsonRpcSuccess
    const text = (statusRes.result as { content: Array<{ text: string }> }).content[0].text
    assert.match(text, /测试 Bot/)

    // CLI client without UI extension sees only open_bridge and bridge_status (0 leaked saveToken/saveConfig helpers)
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {} },
    })
    const cliTools = ((await server.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/list' })) as JsonRpcSuccess).result as {
      tools: Array<{ name: string }>
    }
    assert.deepEqual(cliTools.tools.map(t => t.name), [OPEN_BRIDGE_TOOL, BRIDGE_STATUS_TOOL, BRIDGE_REPLY_TOOL])
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('LocalBridgeDaemon enforces IPC auth, encrypts tokens via SecureDataStore, and syncs live snapshots over BridgeIpcClient', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'puresoft-agy-bridge-daemon-'))
  const store = new SecureDataStore({ dataDir: dir })
  const daemon = new LocalBridgeDaemon({
    store,
    buildIdentity: { buildVersion: '1.0.0', buildHash: 'test-hash', buildTime: 10 },
    ownershipCheckMs: 0,
    createCliRunner: () => ({
      executable: 'mock-agy',
      probe: async () => ({ available: true, detail: 'mock-agy' }),
      runTurn: async () => ({ conversationId: 'c1', response: 'ok' }),
    }),
    createBotClient: () => ({
      on() { return () => {} },
      connect() {},
      disconnect() {},
      sendTyping: async () => {},
      sendMessage: async () => ({ id: '1' } as never),
      editMessage: async () => ({ id: '1' } as never),
      downloadMedia: async () => new Uint8Array(),
      uploadMedia: async () => ({ id: '1' } as never),
    }) as never,
  })

  const client = new BridgeIpcClient({
    dataDir: dir,
    buildIdentity: { buildVersion: '1.0.0', buildHash: 'test-hash', buildTime: 10 },
    daemonScriptPath: 'unused',
  })

  try {
    const meta = await daemon.start()

    // Unauthorized IPC connection must be rejected
    const unauth = await new Promise<{ code?: string }>(resolveFn => {
      const sock = net.connect(meta.pipePath)
      let resp: { code?: string } = {}
      const rl = createInterface({ input: sock })
      rl.on('line', line => { resp = JSON.parse(line) })
      sock.once('connect', () => {
        sock.write(JSON.stringify({ type: 'req', id: 1, method: 'daemon.auth', params: { token: 'bad' } }) + '\n')
      })
      sock.on('close', () => { rl.close(); resolveFn(resp) })
    })
    assert.equal(unauth.code, 'UNAUTHORIZED')

    // Authenticated BridgeIpcClient saves config + encrypted token and observes live state
    await client.saveConfig({
      allowedUsernames: 'young',
      botMappings: [{ id: 'bot1', name: '守护测试 Bot', defaultMode: 'dedicated' }],
    })
    const snap = await client.saveToken('bot1', 'psb_secret_token_999')
    assert.equal(snap.daemonPid, process.pid)
    assert.equal(snap.bots.length, 1)
    assert.equal(snap.bots[0].tokenSet, true)

    const rawSecrets = await readFile(join(dir, 'secrets.json'), 'utf8')
    assert.ok(!rawSecrets.includes('psb_secret_token_999') || process.platform !== 'win32')
    if (process.platform === 'win32') {
      assert.ok(rawSecrets.includes('"__format": "dpapi-v1"'))
      assert.ok(!rawSecrets.includes('psb_secret_token_999'), 'Bot Token must be DPAPI-encrypted on Windows')
    }
  } finally {
    await client.close()
    await daemon.close('test-done')
    await rm(dir, { recursive: true, force: true })
  }
})
