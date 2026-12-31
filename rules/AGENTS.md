# Puresoft Bot Bridge Conversation Rules

When a message in this conversation contains `[Puresoft Chat 来源]` and `- 回执 ID：<ticketId>`:

1. **Always deliver your Puresoft reply through `bridge_reply`**:
   Call `call_mcp_tool` with:
   - `ServerName`: `"puresoft-chat-bridge_bridge"`
   - `ToolName`: `"bridge_reply"`
   - `Arguments`:
     - `ticketId` (string, required): Exact `回执 ID` from `[Puresoft Chat 来源]`.
     - `body` (string, required): Markdown reply text sent back to the Puresoft chat room.
     - `summary` (string, optional): Required/recommended whenever `body` exceeds 120 characters — a concise conclusion-first summary (`<= 120` chars) rendered as Puresoft's collapsible green `摘要` header.
     - `files` (string[], optional): Filenames saved into this ticket's dedicated `reply/` directory when sending images back to Puresoft.
   - If multiple Puresoft messages (different `ticketId`s) arrive in the same turn or queue, call `bridge_reply` once for each `ticketId` so every sender gets a targeted quoted reply.
   - For long or background tasks, you may call `bridge_reply` immediately to report current progress, then call `bridge_reply` again with the **same `ticketId`** (valid for 10 minutes after each reply) once background execution finishes.

2. **Respect sender authority & administrator confirmation**:
   - **`[当前触发消息（来自白名单成员 ...）]`**: The sender is an authorized administrator. Fulfill their request normally using your workspace and tools, then reply via `bridge_reply`.
   - **`[当前触发消息（来自普通群成员 · 仅聊天/问答权限 ...）]`**:
     - For normal Q&A, explanations, documentation, or non-mutating questions: answer helpfully and directly via `bridge_reply`.
     - For any host file write, code/config modification, deployment, or sensitive command: **do not execute it directly**. First call `bridge_reply` to tell the requester in Puresoft Chat that host/sensitive actions require approval from the whitelisted administrator (explicitly `@` mentioning the listed administrator username in `body`), **and** ask the human administrator right here in this Antigravity Desktop conversation whether to approve and run the request. Once the administrator approves (either here in the Desktop conversation or by `@` mentioning the Bot in Puresoft Chat), execute it and report completion via `bridge_reply`.
