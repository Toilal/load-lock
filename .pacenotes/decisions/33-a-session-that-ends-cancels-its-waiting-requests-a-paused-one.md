---
issue: 33
date: 2026-12-24
paths: ["src/core/state.ts", "src/cli/hook.ts", "src/shared/cancel-waiting.ts", "src/adapters/opencode/plugin.ts"]
---
# A session that ends cancels its waiting requests; a paused one lives an hour

**Why**: A request nobody will claim reserves capacity, then blocks its op key. Where the harness says that a session is over, its waiting requests are cancelled at once. The MCP server sees its connection close on a reconnection too, so it cancels nothing: the one-hour bound covers the rest. Held permits are never touched, a job may outlive its session.

**Ruled out**: - Cancelling when an MCP connection closes: a reconnection would lose its place in the queue. - Cancelling requests made under `LOAD_LOCK_AGENT`: other sessions may share it.
