---
issue: 11
date: 2026-12-24
paths: ["src/cli/hook.ts", "src/shared/identity.ts"]
---
# Codex and Cursor hooks look for offers under the harness process, not the session id

**Why**: Only Claude Code exports its session id to its MCP server and shells. Nothing is ever acquired under the session id of Codex or Cursor: their CLI and MCP server go by the harness process, an ancestor of the hooks too.

**Ruled out**: - Asking `pending` for `codex:<session_id>`: the Stop hook would go silent. - Falling back to the cwd when the session has no offer: it would hand over those of other sessions.
