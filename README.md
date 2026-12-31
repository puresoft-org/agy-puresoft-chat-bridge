# Puresoft Bot for Google Antigravity

将 Puresoft Chat Bot（`/bot/ws`）桥接到本机 Google Antigravity 会话：通过插件内置后台 **Sidecar** 随 Antigravity App 自动启停与保活，并在右侧边栏提供可视化 **Puresoft Bot** 配置与监控面板（支持自定义入口与面板显示名称）。

## 核心特性

- **Sidecar 自动托管 + 可视化配置面板**：启用插件后，Antigravity App 自动在后台拉起并守护 `sidecars/bot-bridge` 进程；同时可通过右侧边栏 **`+` → Puresoft Bot**（或左侧栏 **Plugins** 全屏视图、`/puresoft-chat-bridge` 指令）管理全局白名单、自定义入口与面板名称、配置多个 Bot 映射、加密保存 `psb_...` 密钥并查看实时连接与脱敏日志，保存后热重载即刻生效。
- **直接投递 Antigravity 桌面端真实活会话（与桌面工作台实时互通）**：在 Antigravity App 内通过官方 Sidecar `agentapi`（`new-conversation` / `send-message --as-user`）直接将 Puresoft 消息投递到桌面端可见的真实会话中——支持在面板下拉框直接**绑定任意已打开的 Antigravity 桌面主会话**，管理员平时在桌面端与 Agent 协作的上下文与 Puresoft 群聊无缝共享（无桌面端环境时自动回退至 `agy` CLI 无头模式）。
- **非阻塞异步回执邮箱（`Replies` + `bridge_reply` MCP 工具）**：完整对齐 `puresoft-chat-bridge` 异步票据模型——投递即刻释放队列（多人同时 `@Bot` 不互锁、按 `ticketId` 分别引用回复），每张回执支持 `<= 120` 字折叠 `摘要`、专用 `reply/` 目录多图回传，并在每次回复后保留 **10 分钟异步补报窗口**（支持“先回进度、后台任务跑完再补报结果”以及“普通群友请求敏感操作时，在桌面端向管理员发起确认、批准后再回传结果”），同时内置 `transcript.jsonl` 自动兜底监听。
- **灵活会话路由与聊天指令**：
  - `dedicated`（每会话独立）：每个 Puresoft 单聊或群聊自动绑定各自独立的 Antigravity 会话；
  - `home`（共享主会话）：同一 Bot 的所有 `/home` 会话共享同一个 Antigravity 主会话记忆；
  - 白名单管理员可在私聊或群聊发送 `/home`、`/new`、`/status`（支持 `@bot /new` 形式）随时切换或查看路由状态。
- **多模态收发图与群聊近期上下文**：
  - 每个群自动缓冲最近 30 条静默消息摘要（状态文件仅存消息元数据与媒体 ID/大小，绝不落盘签名 URL 或原始图片）；
  - 触发转发时在 8000 字预算内自动下载触发消息附件与最近最多 4 张群背景图片到本次问答私有目录，并通过 `--add-dir` 授权 Antigravity `read_file` 多模态读图；
  - 白名单管理员触发时，Agent 写入本次问答专用 `reply/` 目录的图片（PNG/JPG/GIF/WebP/HEIC，最多 9 张）会自动去重上传回传到聊天中，结束后立即清理临时目录。
- **双重安全边界**：
  - 私聊与 `/home`、`/new`、`/status` 控制命令严格限 `allowedUsernames` 白名单管理员；其他 Bot 与自身消息始终过滤，杜绝循环互 `@`；
  - 可选开启 `allowAllGroupMembers` 允许普通群成员显式 `@Bot` 问答：非白名单触发不仅在提示词注入只读问答权限边界、转义伪造标签并隐藏图片回传目录，还在 CLI 层**强制启用 `--sandbox` 并剥离写/免确认标志**；
  - Windows 下使用当前用户 DPAPI（`dpapi-v1`）加密 `secrets.json` 并通过 `icacls` 收紧目录与文件 ACL；macOS / Linux 使用 `0700` / `0600` 权限与 Unix 域套接字通信。

## 一行安装

```sh
agy plugin install https://github.com/puresoft-org/agy-puresoft-chat-bridge
```

或从本地目录安装：

```sh
agy plugin install ./agy-puresoft-chat-bridge
```

仓库已包含 `plugin.json`、`mcp_config.json`、`sidecars/bot-bridge/`、图标、配套技能与构建产物（`bundle/bridge.js`、`bundle/server.js`、`bundle/app.html`），安装用户无需运行 `npm`。请先确保本机已完成一次 `agy login` 登录。

## 快速配置流程

1. 在 Puresoft Chat 创建或启用 **WebSocket 模式** 的 Bot（如需缓冲普通群聊背景上下文，请将 Bot 的 `group_policy` 设为 `all`），复制其 `psb_...` Token。
2. 在 Google Antigravity App 右侧边栏点击 **`+` → Puresoft Bot**（或输入 `/puresoft-chat-bridge`）：
   - 在「全局设置」按需自定义 **入口与面板名称**（默认 `Puresoft Bot`），并填写 **白名单管理员用户名**（如 `young`，多个用逗号分隔），点击「保存全局设置」；
   - 点击「**+ 新增 Bot**」，填写映射 ID（如 `dali4`）、显示名称、默认路由模式（独立会话 / 共享主会话）、可选绑定工作区目录、自定义 Agent、模型与管理员执行权限，点击「保存映射」；
   - 在该 Bot 卡片的密钥框中粘贴 `psb_...` Token 并点击「保存密钥」（**切勿将 Token 发到与 AI 的聊天对话中**）。
3. 卡片状态变为绿色「**在线**」后，即可在 Puresoft 私聊或群聊 `@Bot` 与本机 Antigravity Agent 对话。

> 除跟随 Antigravity App Sidecar 自动运行外，也可在服务器上直接以无头方式运行守护进程：
> ```sh
> node bundle/bridge.js --check
> node bundle/bridge.js
> ```

## 源码开发与验证

```sh
git clone https://github.com/puresoft-org/agy-puresoft-chat-bridge.git
cd agy-puresoft-chat-bridge
npm ci
npm run typecheck
npm run build
npm test
npm run verify:browser
npm run validate:agy
```

## 许可

[MIT](./LICENSE) · Copyright (c) 2026 puresoft-org
