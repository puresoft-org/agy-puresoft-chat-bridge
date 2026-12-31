---
name: puresoft-chat-bridge
description: >-
  Open and manage the Puresoft Chat Bot Bridge plugin in Google Antigravity, check background
  Sidecar and Bot WebSocket connection status, or guide Bot Token (psb_...), whitelist, and
  conversation routing configuration. Use when the user invokes /puresoft-chat-bridge or asks
  to connect a Puresoft Chat Bot to Antigravity, inspect Bot bridge status/logs, or configure
  Bot mappings.
---

# Puresoft Bot for Google Antigravity

This plugin bridges Puresoft Chat Bots (`/bot/ws`) to Google Antigravity conversations via a bundled background **Sidecar** (`sidecars/bot-bridge`) and an interactive **MCP App control panel** (`Puresoft Bot`, customizable via `panelTitle`).

## Opening the Control Panel & Checking Status

1. To open or focus the interactive configuration and status panel in the **Antigravity App**, call `open_bridge` on MCP server `puresoft-chat-bridge_bridge` with `{}` (`call_mcp_tool` with `ServerName: "puresoft-chat-bridge_bridge"`, `ToolName: "open_bridge"`, `Arguments: {}`).
2. To inspect live daemon PID, `agy` CLI readiness, connected Bots, active turn counts, and bound conversation counts without opening a UI view (for example, in `agy` CLI), call `bridge_status` with `{}`.
3. Users can also open the panel manually from:
   - **Side panel**: Click **`+`** in the right-hand side panel header (or **Overview > Plugins**) and select **Puresoft Bot** (or their custom `panelTitle`).
   - **Full-page view**: Open **Plugins** in the left sidebar and launch **Puresoft Bot**.
4. **Customizing Names**:
   - **Antigravity tab / sidebar / panel name**: Edit **入口与面板名称** (`panelTitle`) inside the panel's **全局设置** and save (`notifications/tools/list_changed` notifies the host; if the sidebar caches entrypoint labels, restart `puresoft-chat-bridge_bridge` in MCP settings).
   - **Puresoft Chat `@Bot` display name**: Updated by the Bot's human owner in Puresoft Chat's Bot management settings (`PATCH /api/v1/bots/:bot_id`), which broadcasts `user.updated` live without changing `psb_...` tokens.

## Security Rules (Bot Token `psb_...`)

- **Never ask the user to paste a `psb_...` Bot Token into the AI conversation.**
- Guide the user to create a WebSocket-mode Bot in Puresoft Chat (set `group_policy=all` if silent group context buffering is desired), copy its `psb_...` token, and paste it directly into the password box on that Bot's card inside the **Puresoft Bot** panel.
- Tokens are encrypted on Windows with current-user DPAPI (`dpapi-v1`) and NTFS user-only ACLs (`0600` on macOS/Linux) inside `~/.gemini/antigravity/plugin-data/puresoft-chat-bridge/secrets.json`.

## Routing & Chat Commands

- **Admin whitelist (`allowedUsernames`)**: Required before any Bot connection activates. Only whitelisted usernames can trigger DMs or run `/home`, `/new`, and `/status` (including `@bot /new`).
- **Group member Q&A (`allowAllGroupMembers`)**: Optional. When enabled, non-Bot human group members who explicitly `@` mention the Bot can ask questions; their runs are automatically forced into `--sandbox` with default read-only permissions and an injected non-admin authority boundary.
- **Routing modes**:
  - `dedicated`: Each Puresoft DM or group binds its own persistent Antigravity `conversation_id` (`/new` resets the binding for the next message).
  - `home`: All rooms in `/home` mode for that Bot share one persistent Antigravity Home conversation.
