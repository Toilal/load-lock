---
issue: 11
date: 2026-12-24
paths: ["src/core/state.ts", "src/cli/hook.ts", "src/shared/identity.ts"]
---
# A session owns the requests of its harness process, beside those of its agent id

**Why**: One session can derive several agent ids: after `/clear` a Claude Code MCP server keeps the session id it was started with, and the session ids of Codex and Cursor reach none of their other processes. The harness process is common to all of them. OpenCode sends none, since its process serves several sessions.

**Ruled out**: - Asking only for the id derived from `session_id`: the hooks go silent after `/clear`. - Falling back to the cwd when the session has no offer: it hands over those of other sessions.
