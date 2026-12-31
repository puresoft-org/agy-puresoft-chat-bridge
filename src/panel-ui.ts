import {
  DELETE_TOKEN_TOOL,
  EVENTS_RESOURCE_URI,
  GET_SNAPSHOT_TOOL,
  MCP_APPS_PROTOCOL_VERSION,
  PANEL_TITLE,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  POLL_EVENTS_TOOL,
  RELOAD_BRIDGE_TOOL,
  RESET_ROUTES_TOOL,
  SAVE_CONFIG_TOOL,
  SAVE_TOKEN_TOOL,
  type BotEffort,
  type BotMapping,
  type BotPermissionMode,
  type BotRoutingMode,
  type BotRuntimeStatus,
  type BridgeConfig,
  type BridgePollResult,
  type BridgeSnapshot,
  type ToolEnvelope,
} from './types.ts'

type ThemeMode = 'light' | 'dark'

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface CallToolResult {
  isError?: boolean
  content?: Array<{ type?: string; text?: string }>
}

// Keep concurrent `tools/call` strictly <= 4 (1 long-poll + at most 2 foreground RPCs).
class RpcLimiter {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly limit = 2) {}

  get inFlight(): number {
    return this.active
  }

  acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active++
      let done = false
      return Promise.resolve(() => {
        if (done) return
        done = true
        this.release()
      })
    }
    return new Promise(resolveFn => {
      this.queue.push(() => {
        let done = false
        resolveFn(() => {
          if (done) return
          done = true
          this.release()
        })
      })
    })
  }

  private release(): void {
    const next = this.queue.shift()
    if (next) next()
    else this.active = Math.max(0, this.active - 1)
  }
}

const limiter = new RpcLimiter(2)
const pending = new Map<number, PendingCall>()
let nextId = 1
let handshakeReady = false
let subscribed = false
let subscribeSettled = false
let longPollRunning = false
let eventCursor = 0
let eventEpoch = ''
let currentTheme: ThemeMode = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
let latestSnapshot: BridgeSnapshot | undefined
let editingBotId: string | null = null
let toastTimer = 0

function el<T extends HTMLElement = HTMLElement>(selector: string): T {
  return document.querySelector<T>(selector)!
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  return node
}

function showToast(text: string): void {
  const node = el('#toast')
  const layer = document.querySelector('dialog[open]') ?? document.body
  layer.append(node)
  node.textContent = text
  node.hidden = false
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { node.hidden = true }, 2800)
}

function applyTheme(theme: ThemeMode, vars?: Record<string, string>, fontCss?: string): void {
  currentTheme = theme
  const root = document.documentElement
  root.dataset.theme = theme
  root.style.colorScheme = theme
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      if (k.startsWith('--') && typeof v === 'string') root.style.setProperty(k, v)
    }
  }
  if (fontCss?.trim()) {
    let tag = document.getElementById('agy-host-fonts') as HTMLStyleElement | null
    if (!tag) {
      tag = document.createElement('style')
      tag.id = 'agy-host-fonts'
      document.head.append(tag)
    }
    tag.textContent = fontCss
  }
}

function applyHostContext(ctx: unknown): void {
  if (!ctx || typeof ctx !== 'object') return
  const rec = ctx as Record<string, unknown>
  const theme = rec.theme === 'dark' || rec.theme === 'light' ? rec.theme : currentTheme
  const styles = rec.styles as { variables?: Record<string, string>; css?: { fonts?: string } } | undefined
  applyTheme(theme, styles?.variables, styles?.css?.fonts)
}

function sendNotification(method: string, params: Record<string, unknown> = {}): void {
  window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*')
}

function sendRequest<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
  const id = nextId++
  return new Promise<T>((resolveFn, rejectFn) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      rejectFn(new Error(`Request timed out: ${method}`))
    }, timeoutMs)
    pending.set(id, { resolve: v => resolveFn(v as T), reject: rejectFn, timer })
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*')
  })
}

function parseEnvelope<T>(result: CallToolResult): T {
  const text = result?.content?.find(c => c.type === 'text' && typeof c.text === 'string')?.text
  if (text) {
    const parsed = JSON.parse(text) as ToolEnvelope<T>
    if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
      if (parsed.ok) return parsed.data
      throw new Error(parsed.error || '操作失败')
    }
  }
  if (result?.isError) throw new Error(text || '操作失败')
  return undefined as T
}

async function callTool<T>(name: string, args: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
  await ready
  const release = await limiter.acquire()
  try {
    const raw = await sendRequest<CallToolResult>('tools/call', { name, arguments: args }, timeoutMs)
    return parseEnvelope<T>(raw)
  } finally {
    release()
  }
}

window.addEventListener('message', event => {
  if (event.source && event.source !== window.parent) return
  const msg = event.data as Record<string, unknown> | null
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return

  if (typeof msg.id === 'number' && ('result' in msg || 'error' in msg)) {
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    clearTimeout(entry.timer)
    if ('error' in msg && msg.error && typeof msg.error === 'object') {
      entry.reject(new Error(String((msg.error as { message?: unknown }).message || 'RPC Error')))
    } else {
      entry.resolve(msg.result)
    }
    return
  }

  if (typeof msg.method === 'string') {
    const params = (msg.params && typeof msg.params === 'object') ? msg.params as Record<string, unknown> : {}
    if (msg.method === 'ping' && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
      window.parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*')
      return
    }
    if (msg.method === 'ui/resource-teardown' && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
      window.parent.postMessage({ jsonrpc: '2.0', id: msg.id, result: {} }, '*')
      return
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyHostContext(params)
      return
    }
    if (msg.method === 'notifications/resources/updated' && params.uri === EVENTS_RESOURCE_URI) {
      subscribed = true
      subscribeSettled = true
      void refreshSnapshot()
    }
  }
})

function stateBadge(bot: BotRuntimeStatus): { label: string; cls: string } {
  switch (bot.state) {
    case 'connected': return { label: '在线', cls: 'ok' }
    case 'connecting': return { label: '连接中', cls: 'warn' }
    case 'reconnecting': return { label: '正在重连', cls: 'warn' }
    case 'unconfigured': return { label: '待配 Token', cls: 'neutral' }
    case 'error': return { label: '配置异常', cls: 'err' }
    default: return { label: '离线', cls: 'neutral' }
  }
}

function renderSnapshot(snap: BridgeSnapshot, syncInputs = false): void {
  latestSnapshot = snap
  eventCursor = snap.eventCursor
  eventEpoch = snap.eventEpoch

  const effectiveTitle = snap.config.panelTitle?.trim() || PANEL_TITLE
  document.title = effectiveTitle
  el('#panelHeading').textContent = effectiveTitle

  const connected = snap.bots.filter(b => b.state === 'connected').length
  el('#daemonMeta').textContent =
    `守护进程 PID ${snap.daemonPid} · 在线 Bot ${connected}/${snap.bots.length} · 白名单 ${snap.allowedList.length} 人`
  el('#dataDirHint').textContent = snap.dataDir

  const cliBadge = el('#cliBadge')
  const isDesktop = snap.driver === 'desktop-agentapi'
  cliBadge.textContent = snap.agyCliAvailable
    ? (isDesktop ? '桌面实时会话就绪' : 'agy CLI 就绪')
    : '投递通道不可用'
  cliBadge.className = `pill ${snap.agyCliAvailable ? 'ok' : 'err'}`
  cliBadge.title = snap.agyCliDetail

  if (syncInputs || document.activeElement?.closest('#configForm') === null) {
    el<HTMLInputElement>('#panelTitle').value = snap.config.panelTitle ?? ''
    el<HTMLInputElement>('#serverUrl').value = snap.config.serverUrl
    el<HTMLInputElement>('#allowedUsernames').value = snap.config.allowedUsernames
    el<HTMLInputElement>('#agyCli').value = snap.config.agyCli ?? ''
    el<HTMLInputElement>('#allowAllGroupMembers').checked = snap.config.allowAllGroupMembers
  }

  renderBots(snap.bots)
  renderLogs(snap)
}

function renderBots(bots: BotRuntimeStatus[]): void {
  const container = el('#botList')
  // Preserve unsaved token text if the user is actively typing a token in a row.
  const activeInput = document.activeElement as HTMLInputElement | null
  if (activeInput?.dataset.tokenFor) return

  if (!bots.length) {
    container.replaceChildren(
      make('div', 'empty', '暂未添加 Bot 映射。点击右上角「+ 新增 Bot」，填入映射 ID 与显示名称后再保存 psb_... Token。'),
    )
    return
  }

  container.replaceChildren(...bots.map(bot => {
    const card = make('article', 'bot-card')
    card.dataset.botId = bot.id

    const head = make('div', 'bot-head')
    const title = make('div', 'bot-title')
    title.append(make('strong', '', bot.name), make('code', '', bot.id))
    if (bot.botUsername) title.append(make('span', 'muted', '@' + bot.botUsername))
    if (bot.botDisplayName && bot.botDisplayName !== bot.name) {
      title.append(make('span', 'muted', `（Puresoft 昵称：${bot.botDisplayName}）`))
    }
    const badgeInfo = stateBadge(bot)
    title.append(make('span', `pill ${badgeInfo.cls}`, badgeInfo.label))
    if (bot.activeTurns > 0) {
      title.append(make('span', 'pill warn', `响应中 ${bot.activeTurns}`))
    }

    const controls = make('div', 'row-gap')
    const editBtn = make('button', 'btn soft', '编辑')
    editBtn.type = 'button'
    editBtn.onclick = () => openBotDialog(bot)

    const resetBtn = make('button', 'btn quiet', '重置会话')
    resetBtn.type = 'button'
    resetBtn.onclick = async () => {
      resetBtn.disabled = true
      try {
        const next = await callTool<BridgeSnapshot>(RESET_ROUTES_TOOL, { botId: bot.id })
        renderSnapshot(next)
        showToast(`已重置 ${bot.name} 的会话绑定`)
      } catch (err) {
        showToast(err instanceof Error ? err.message : '重置失败')
      } finally {
        resetBtn.disabled = false
      }
    }

    const delBtn = make('button', 'btn danger', '删除')
    delBtn.type = 'button'
    delBtn.onclick = async () => {
      if (!latestSnapshot) return
      delBtn.disabled = true
      try {
        const remaining = latestSnapshot.config.botMappings.filter(m => m.id !== bot.id)
        await callTool<BridgeSnapshot>(DELETE_TOKEN_TOOL, { botId: bot.id }).catch(() => {})
        const next = await callTool<BridgeSnapshot>(SAVE_CONFIG_TOOL, { botMappings: remaining })
        renderSnapshot(next, true)
        showToast(`已删除 Bot「${bot.name}」`)
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除失败')
      } finally {
        delBtn.disabled = false
      }
    }

    controls.append(editBtn, resetBtn, delBtn)
    head.append(title, controls)

    const meta = make('div', 'bot-meta')
    meta.append(
      make('span', '', `路由：${bot.defaultMode === 'home' ? '共享桌面主会话' : '每会话独立'}`),
      make('span', '', `已绑定路由：${bot.boundRouteCount}`),
    )
    if (bot.defaultMode === 'home') {
      const homeText = bot.homeConversationTitle
        ? `${bot.homeConversationTitle} (${bot.homeConversationId?.slice(0, 8)})`
        : (bot.homeConversationId ? bot.homeConversationId.slice(0, 12) : '待首条消息自动创建')
      meta.append(make('span', '', `桌面主会话：${homeText}`))
    }
    if (bot.workspace) meta.append(make('span', '', `工作区：${bot.workspace}`))
    if (bot.agent) meta.append(make('span', '', `Profile/Agent：${bot.agent}`))
    if (bot.model) meta.append(make('span', '', `模型：${bot.model}`))

    const tokenBar = make('div', 'token-bar')
    const tokenInput = make('input')
    tokenInput.type = 'password'
    tokenInput.autocomplete = 'off'
    tokenInput.spellcheck = false
    tokenInput.dataset.tokenFor = bot.id
    tokenInput.placeholder = bot.tokenSet ? '已加密保存 Token（输入新 psb_... 可覆盖）' : '粘贴 Bot Token（psb_...）'

    const saveTokBtn = make('button', 'btn primary', bot.tokenSet ? '更新密钥' : '保存密钥')
    saveTokBtn.type = 'button'
    saveTokBtn.onclick = async () => {
      const val = tokenInput.value.trim()
      if (!val) {
        showToast('请先输入 psb_... Bot Token')
        tokenInput.focus()
        return
      }
      saveTokBtn.disabled = true
      try {
        const next = await callTool<BridgeSnapshot>(SAVE_TOKEN_TOOL, { botId: bot.id, token: val })
        tokenInput.value = ''
        renderSnapshot(next)
        showToast(`已加密保存 ${bot.name} 的 Token`)
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存密钥失败')
      } finally {
        saveTokBtn.disabled = false
      }
    }

    tokenBar.append(tokenInput, saveTokBtn)
    if (bot.tokenSet) {
      const clearTokBtn = make('button', 'btn quiet', '清除密钥')
      clearTokBtn.type = 'button'
      clearTokBtn.onclick = async () => {
        clearTokBtn.disabled = true
        try {
          const next = await callTool<BridgeSnapshot>(DELETE_TOKEN_TOOL, { botId: bot.id })
          renderSnapshot(next)
          showToast(`已清除 ${bot.name} 的 Token`)
        } catch (err) {
          showToast(err instanceof Error ? err.message : '清除失败')
        } finally {
          clearTokBtn.disabled = false
        }
      }
      tokenBar.append(clearTokBtn)
    }

    card.append(head, meta)
    if (bot.lastError) {
      card.append(make('div', 'bot-err', bot.lastError))
    }
    card.append(tokenBar)
    return card
  }))
}

function renderLogs(snap: BridgeSnapshot): void {
  const list = el('#logList')
  if (!snap.logs.length) {
    list.replaceChildren(make('div', 'muted', '暂无日志记录'))
    return
  }
  list.replaceChildren(...snap.logs.slice().reverse().map(entry => {
    const row = make('div', `log-row ${entry.level === 'error' ? 'error' : ''}`)
    const timeText = entry.at.slice(11, 19)
    row.append(make('time', '', timeText))
    if (entry.botId) row.append(make('code', '', entry.botId))
    row.append(make('span', '', entry.text))
    return row
  }))
}

function populateHomeConvSelect(selectedId?: string): void {
  const select = el<HTMLSelectElement>('#botHomeConvSelect')
  const customWrap = el('#botHomeConvCustomWrap')
  const customInput = el<HTMLInputElement>('#botHomeConvCustom')
  const convs = latestSnapshot?.desktopConversations ?? []

  const autoOpt = make('option', '', '自动新建专属桌面会话（首次收到消息时自动创建）')
  autoOpt.value = ''
  const options: HTMLOptionElement[] = [autoOpt]

  let matched = !selectedId
  for (const conv of convs) {
    const opt = make('option', '', `${conv.title} (${conv.id.slice(0, 8)})`)
    opt.value = conv.id
    if (selectedId && conv.id === selectedId) matched = true
    options.push(opt)
  }

  const customOpt = make('option', '', '手动填写其他桌面会话 ID…')
  customOpt.value = '__custom__'
  options.push(customOpt)

  select.replaceChildren(...options)
  if (!selectedId) {
    select.value = ''
    customWrap.hidden = true
    customInput.value = ''
  } else if (matched) {
    select.value = selectedId
    customWrap.hidden = true
    customInput.value = ''
  } else {
    select.value = '__custom__'
    customWrap.hidden = false
    customInput.value = selectedId
  }

  select.onchange = () => {
    customWrap.hidden = select.value !== '__custom__'
    if (!customWrap.hidden) customInput.focus()
  }
}

function openBotDialog(existing?: BotMapping): void {
  const dialog = el<HTMLDialogElement>('#botDialog')
  editingBotId = existing ? existing.id : null
  el('#botDialogTitle').textContent = existing ? `编辑 Bot「${existing.name}」` : '新增 Bot 映射'

  const idInput = el<HTMLInputElement>('#botId')
  idInput.value = existing?.id ?? ''
  idInput.readOnly = Boolean(existing)

  el<HTMLInputElement>('#botName').value = existing?.name ?? ''
  el<HTMLSelectElement>('#botMode').value = existing?.defaultMode ?? 'home'
  populateHomeConvSelect(existing?.homeConversationId)
  el<HTMLSelectElement>('#botPerm').value = existing?.permissionMode ?? 'default'
  el<HTMLInputElement>('#botWorkspace').value = existing?.workspace ?? ''
  el<HTMLInputElement>('#botAgent').value = existing?.agent ?? ''
  el<HTMLInputElement>('#botModel').value = existing?.model ?? ''
  el<HTMLSelectElement>('#botEffort').value = existing?.effort ?? ''
  el<HTMLInputElement>('#botStream').checked = existing?.streamReplies !== false

  dialog.showModal()
}

async function refreshSnapshot(syncInputs = false): Promise<void> {
  const snap = await callTool<BridgeSnapshot>(GET_SNAPSHOT_TOOL)
  renderSnapshot(snap, syncInputs)
}

async function runLongPollLoop(): Promise<void> {
  if (longPollRunning) return
  longPollRunning = true
  try {
    while (handshakeReady && subscribeSettled && !subscribed) {
      try {
        const raw = await sendRequest<CallToolResult>('tools/call', {
          name: POLL_EVENTS_TOOL,
          arguments: { afterSeq: eventCursor, epoch: eventEpoch || undefined, waitMs: 8_000 },
        }, 20_000)
        const polled = parseEnvelope<BridgePollResult>(raw)
        if (polled?.snapshot) {
          renderSnapshot(polled.snapshot)
        } else if (polled) {
          eventCursor = polled.cursor
          eventEpoch = polled.epoch
        }
      } catch {
        await new Promise(r => setTimeout(r, 600))
      }
    }
  } finally {
    longPollRunning = false
  }
}

applyTheme(currentTheme)

const ready = (async () => {
  const initRes = await sendRequest<{ protocolVersion?: string; hostContext?: unknown }>('ui/initialize', {
    appInfo: { name: PLUGIN_NAME, version: PLUGIN_VERSION },
    appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
  }, 15_000)
  applyHostContext(initRes?.hostContext)
  sendNotification('ui/notifications/initialized', {})
  handshakeReady = true
  sendNotification('ui/notifications/size-changed', { width: window.innerWidth || 480, height: 720 })

  void (async () => {
    try {
      await sendRequest('resources/subscribe', { uri: EVENTS_RESOURCE_URI }, 1_500)
      subscribed = true
      subscribeSettled = true
    } catch {
      subscribed = false
      subscribeSettled = true
      void runLongPollLoop()
    }
  })()
})()

void refreshSnapshot(true).catch(err => {
  el('#daemonMeta').textContent = `连接失败：${err instanceof Error ? err.message : String(err)}`
})

el('#reloadBtn').onclick = async () => {
  const btn = el<HTMLButtonElement>('#reloadBtn')
  btn.disabled = true
  try {
    const snap = await callTool<BridgeSnapshot>(RELOAD_BRIDGE_TOOL)
    renderSnapshot(snap, true)
    showToast('已重载桥接配置与 Bot 连接')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '重载失败')
  } finally {
    btn.disabled = false
  }
}

async function saveGlobalConfig(): Promise<void> {
  const form = el<HTMLFormElement>('#configForm')
  if (!form.reportValidity()) return
  const btn = el<HTMLButtonElement>('#saveConfigBtn')
  btn.disabled = true
  try {
    const prevTitle = latestSnapshot?.config.panelTitle ?? ''
    const nextTitle = el<HTMLInputElement>('#panelTitle').value.trim()
    const payload: Partial<BridgeConfig> = {
      panelTitle: nextTitle,
      serverUrl: el<HTMLInputElement>('#serverUrl').value.trim(),
      allowedUsernames: el<HTMLInputElement>('#allowedUsernames').value.trim(),
      agyCli: el<HTMLInputElement>('#agyCli').value.trim(),
      allowAllGroupMembers: el<HTMLInputElement>('#allowAllGroupMembers').checked,
    }
    const snap = await callTool<BridgeSnapshot>(SAVE_CONFIG_TOOL, payload as Record<string, unknown>)
    renderSnapshot(snap, true)
    showToast(
      prevTitle !== (snap.config.panelTitle ?? '')
        ? '全局设置与面板名称已保存（如侧栏/Tab 缓存未刷新，重启 MCP 服务即可更新）'
        : '全局设置已保存并生效',
    )
  } catch (err) {
    showToast(err instanceof Error ? err.message : '保存设置失败')
  } finally {
    btn.disabled = false
  }
}

el('#saveConfigBtn').onclick = () => { void saveGlobalConfig() }
el('#configForm').onsubmit = event => {
  event.preventDefault()
  void saveGlobalConfig()
}

el('#addBotBtn').onclick = () => openBotDialog()
el('#closeDialogBtn').onclick = () => el<HTMLDialogElement>('#botDialog').close()
el('#cancelDialogBtn').onclick = () => el<HTMLDialogElement>('#botDialog').close()

el('#resetAllRoutesBtn').onclick = async () => {
  const btn = el<HTMLButtonElement>('#resetAllRoutesBtn')
  btn.disabled = true
  try {
    const snap = await callTool<BridgeSnapshot>(RESET_ROUTES_TOOL, {})
    renderSnapshot(snap)
    showToast('已重置所有 Bot 的会话路由绑定')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '重置失败')
  } finally {
    btn.disabled = false
  }
}

async function submitBotMapping(): Promise<void> {
  if (!latestSnapshot) return
  const form = el<HTMLFormElement>('#botForm')
  if (!form.reportValidity()) return
  const submitBtn = el<HTMLButtonElement>('#submitBotBtn')
  submitBtn.disabled = true
  try {
    const selHome = el<HTMLSelectElement>('#botHomeConvSelect').value
    const resolvedHomeConvId = selHome === '__custom__'
      ? el<HTMLInputElement>('#botHomeConvCustom').value.trim()
      : selHome.trim()

    const nextBot: BotMapping = {
      id: el<HTMLInputElement>('#botId').value.trim(),
      name: el<HTMLInputElement>('#botName').value.trim(),
      defaultMode: el<HTMLSelectElement>('#botMode').value as BotRoutingMode,
      ...(resolvedHomeConvId ? { homeConversationId: resolvedHomeConvId } : {}),
      permissionMode: el<HTMLSelectElement>('#botPerm').value as BotPermissionMode,
      workspace: el<HTMLInputElement>('#botWorkspace').value.trim() || undefined,
      agent: el<HTMLInputElement>('#botAgent').value.trim() || undefined,
      model: el<HTMLInputElement>('#botModel').value.trim() || undefined,
      effort: (el<HTMLSelectElement>('#botEffort').value || undefined) as BotEffort | undefined,
      streamReplies: el<HTMLInputElement>('#botStream').checked,
    }

    const existing = latestSnapshot.config.botMappings
    if (!editingBotId && existing.some(b => b.id === nextBot.id)) {
      throw new Error(`Bot ID「${nextBot.id}」已存在`)
    }
    const updatedList = editingBotId
      ? existing.map(b => (b.id === editingBotId ? nextBot : b))
      : [...existing, nextBot]

    const snap = await callTool<BridgeSnapshot>(SAVE_CONFIG_TOOL, { botMappings: updatedList })
    el<HTMLDialogElement>('#botDialog').close()
    renderSnapshot(snap, true)
    showToast(editingBotId ? `已更新 Bot「${nextBot.name}」` : `已添加 Bot「${nextBot.name}」，请为其保存 psb_... Token`)
  } catch (err) {
    showToast(err instanceof Error ? err.message : '保存映射失败')
  } finally {
    submitBtn.disabled = false
  }
}

el('#submitBotBtn').onclick = () => { void submitBotMapping() }
el('#botForm').onsubmit = event => {
  event.preventDefault()
  void submitBotMapping()
}

Object.defineProperty(window, '__puresoftAgyBridgeHost', {
  value: Object.freeze({
    getDiagnostics: () => ({
      handshakeReady,
      subscribed,
      longPollRunning,
      eventCursor,
      eventEpoch,
      theme: currentTheme,
      inFlightCalls: limiter.inFlight + (longPollRunning ? 1 : 0),
    }),
  }),
  enumerable: false,
  configurable: false,
})
