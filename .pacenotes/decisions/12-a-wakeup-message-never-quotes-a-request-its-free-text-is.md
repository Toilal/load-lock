---
issue: 12
date: 2026-12-24
paths: ["src/cli/hook.ts", "src/adapters/opencode/plugin.ts", "src/shared/text.ts"]
---
# A wakeup message never quotes a request; its free text is cleaned, not refused

**Why**: The model reads a wakeup message as a prompt, and another agent may have written the reason, op key, label or pool name: the agent reads those with `pending`. Control characters are replaced, not refused, so that no caller breaks. The CLI and the dashboard clean what they print too: the daemon may be older.

**Ruled out**: - Quoting the cleaned text: it still holds another agent's words. - Cutting a long op key without a hash: two keys would become one request.
