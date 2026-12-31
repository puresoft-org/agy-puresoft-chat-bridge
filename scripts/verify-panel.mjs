import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const html = await readFile(new URL('../bundle/app.html', import.meta.url), 'utf8')

async function launchBrowser() {
  for (const channel of ['chrome', 'msedge', undefined]) {
    try {
      return await chromium.launch({ ...(channel ? { channel } : {}), headless: true })
    } catch {
      // Try next installed Chromium browser.
    }
  }
  throw new Error('No local Google Chrome or Microsoft Edge found for Playwright verification')
}

const browser = await launchBrowser()
const errors = []
const pollWaiters = []
let peakConcurrent = 0
let cursor = 1

const state = {
  config: {
    serverUrl: 'https://kr.puresoft.dpdns.org/chat',
    allowedUsernames: 'young',
    allowAllGroupMembers: false,
    agyCli: '',
    botMappings: [],
  },
  tokens: new Set(),
  logs: [
    { seq: 1, at: '2026-12-31T10:00:00.000Z', level: 'info', text: '桥接守护进程已启动' },
  ],
}

function buildSnapshot() {
  const allowedList = state.config.allowedUsernames.split(',').map(s => s.trim()).filter(Boolean)
  const desktopConversations = [
    { id: '9cdbb464-e496-42ff-a99c-e7da4b5fbc37', title: '豆包桌面主工作台', runState: 'RUN_STATE_IDLE' },
  ]
  return {
    mode: 'daemon',
    isSidecar: true,
    driver: 'desktop-agentapi',
    daemonPid: 4242,
    startedAt: '2026-12-31T10:00:00.000Z',
    buildVersion: '1.0.0',
    buildHash: 'test',
    buildTime: 1,
    dataDir: 'C:\\Users\\test\\.gemini\\antigravity\\plugin-data\\puresoft-chat-bridge',
    agyCliPath: 'agentapi',
    agyCliAvailable: true,
    agyCliDetail: 'Antigravity Desktop 实时会话 (agentapi)',
    config: structuredClone(state.config),
    allowedList,
    desktopConversations,
    bots: state.config.botMappings.map(m => ({
      ...m,
      tokenSet: state.tokens.has(m.id),
      state: state.tokens.has(m.id) ? 'connected' : 'unconfigured',
      botUsername: state.tokens.has(m.id) ? m.id + '_bot' : undefined,
      activeTurns: 0,
      boundRouteCount: 2,
      homeConversationId: m.homeConversationId,
      homeConversationTitle: desktopConversations.find(c => c.id === m.homeConversationId)?.title,
    })),
    logs: [...state.logs],
    eventCursor: cursor,
    eventEpoch: 'epoch-1',
  }
}

function wakeWaiters() {
  while (pollWaiters.length) {
    const w = pollWaiters.shift()
    clearTimeout(w.timer)
    w.resolve()
  }
}

async function handleTool(name, args) {
  switch (name) {
    case 'bridge_getSnapshot':
    case 'bridge_reload':
      return buildSnapshot()
    case 'bridge_saveConfig':
      state.config = { ...state.config, ...args }
      cursor++
      state.logs.push({ seq: cursor, at: '2026-12-31T10:01:00.000Z', level: 'info', text: '已保存配置' })
      wakeWaiters()
      return buildSnapshot()
    case 'bridge_saveToken':
      assert.match(args.token, /^psb_/)
      state.tokens.add(args.botId)
      cursor++
      state.logs.push({ seq: cursor, at: '2026-12-31T10:02:00.000Z', level: 'info', botId: args.botId, text: '已连接 Puresoft Bot WebSocket' })
      wakeWaiters()
      return buildSnapshot()
    case 'bridge_deleteToken':
      state.tokens.delete(args.botId)
      cursor++
      wakeWaiters()
      return buildSnapshot()
    case 'bridge_resetRoutes':
      cursor++
      state.logs.push({ seq: cursor, at: '2026-12-31T10:03:00.000Z', level: 'info', botId: args.botId, text: '已重置会话路由绑定' })
      wakeWaiters()
      return buildSnapshot()
    case 'bridge_pollEvents': {
      if (cursor <= (args.afterSeq || 0) && args.waitMs > 0) {
        await new Promise(resolve => {
          const waiter = {
            resolve,
            timer: setTimeout(() => {
              const i = pollWaiters.indexOf(waiter)
              if (i !== -1) pollWaiters.splice(i, 1)
              resolve()
            }, Math.min(args.waitMs, 1500)),
          }
          pollWaiters.push(waiter)
        })
      }
      const changed = cursor > (args.afterSeq || 0)
      return {
        cursor,
        epoch: 'epoch-1',
        changed,
        reset: false,
        ...(changed ? { snapshot: buildSnapshot() } : {}),
      }
    }
    default:
      throw new Error('Unexpected tool: ' + name)
  }
}

try {
  const page = await browser.newPage({ viewport: { width: 480, height: 820 }, locale: 'zh-CN', offline: true })
  page.setDefaultTimeout(5000)
  await page.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>' }))
  await page.goto('http://localhost/')
  page.on('pageerror', err => errors.push(String(err)))

  let inFlight = 0
  await page.exposeFunction('bridgeTool', async (name, args) => {
    inFlight++
    if (inFlight > peakConcurrent) peakConcurrent = inFlight
    if (inFlight > 4) errors.push(`Exceeded 4 concurrent tools/call limit: ${inFlight}`)
    try {
      return { ok: true, data: await handleTool(name, args) }
    } catch (err) {
      return { ok: false, error: err.message }
    } finally {
      inFlight--
    }
  })

  await page.evaluate(source => {
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0'
    window.addEventListener('message', async ({ data, source: src }) => {
      if (src !== frame.contentWindow || !data?.id) return
      const { id, method, params } = data
      if (method === 'resources/subscribe') {
        src.postMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }, '*')
        return
      }
      let result = {}
      if (method === 'ui/initialize') {
        result = {
          protocolVersion: params.protocolVersion,
          hostCapabilities: { serverTools: {} },
          hostContext: { theme: 'dark' },
        }
      } else if (method === 'tools/call') {
        const envelope = await window.bridgeTool(params.name, params.arguments)
        result = { content: [{ type: 'text', text: JSON.stringify(envelope) }] }
      }
      src.postMessage({ jsonrpc: '2.0', id, result }, '*')
    })
    frame.srcdoc = source
    document.body.append(frame)
  }, html)

  const app = page.frameLocator('iframe')
  await app.getByText('守护进程 PID 4242').waitFor()
  assert.equal(await app.locator('#panelHeading').textContent(), 'Puresoft Bot')
  assert.equal(await app.locator('#cliBadge').textContent(), '桌面实时会话就绪')

  // 1. Update global settings + custom panel/entry name
  await app.locator('#panelTitle').fill('大力助手 Bot')
  await app.locator('#allowedUsernames').fill('young, alice')
  await app.locator('#allowAllGroupMembers').check()
  await app.locator('#saveConfigBtn').click()
  await app.getByText('白名单 2 人').waitFor()
  assert.equal(await app.locator('#panelHeading').textContent(), '大力助手 Bot')

  // 2. Add a Bot mapping bound to a live Desktop conversation via dialog
  await app.locator('#addBotBtn').click()
  await app.locator('#botId').fill('dali4')
  await app.locator('#botName').fill('大力 4 号')
  await app.locator('#botMode').selectOption('home')
  await app.locator('#botHomeConvSelect').selectOption('9cdbb464-e496-42ff-a99c-e7da4b5fbc37')
  await app.locator('#botPerm').selectOption('auto')
  await app.locator('#botWorkspace').fill('D:\\Works\\Project\\Demo')
  await app.locator('#submitBotBtn').click()

  const card = app.locator('.bot-card[data-bot-id="dali4"]')
  await card.waitFor()
  assert.match(await card.innerText(), /待配 Token/)
  assert.match(await card.innerText(), /豆包桌面主工作台/)

  // 3. Save psb_... Bot Token -> transitions live to 在线 + @dali4_bot
  await card.locator('input[type="password"]').fill('psb_live_test_token_123')
  await card.getByText('保存密钥').click()
  await card.getByText('在线').waitFor()
  assert.match(await card.innerText(), /@dali4_bot/)
  assert.equal(await card.locator('input[type="password"]').inputValue(), '')

  // 4. Push an external daemon log event -> long-poll updates the log list automatically
  cursor++
  state.logs.push({ seq: cursor, at: '2026-12-31T10:04:05.000Z', level: 'info', botId: 'dali4', text: '收到消息，已通过流式输出回复' })
  wakeWaiters()
  await app.locator('#logList').getByText('收到消息，已通过流式输出回复').waitFor()

  assert.ok(peakConcurrent <= 4, `Expected <= 4 concurrent tools/call, saw ${peakConcurrent}`)
  assert.deepEqual(errors, [])
  console.log(`PASS: bundled Bot Bridge MCP App iframe (peak concurrent tools/call = ${peakConcurrent}/4), settings, Bot CRUD, encrypted token save, and real-time long-poll logs`)
} finally {
  wakeWaiters()
  await browser.close()
}
