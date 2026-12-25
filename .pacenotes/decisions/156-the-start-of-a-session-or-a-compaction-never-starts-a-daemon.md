---
issue: 156
date: 2026-12-25
paths: ["src/cli/hook.ts", "src/mcp/server.ts", "src/adapters/opencode/plugin.ts", "src/shared/client.ts", "plugins/hermes/tools.py"]
---
# The start of a session or a compaction never starts a daemon

**Why**: A session that opens or compacts needs the policy, not the daemon, so one stopped on purpose stays so (extends #126). The session is told that none runs and what starts one. Accepted: the first tool call takes about 0.3 s longer, and hooks wired twice give the policy twice, since the daemon is what drops duplicates.

**Ruled out**: Leaving the subscription of the OpenCode plugin to its next attempt, up to 10 s after the first tool call: an offer made meanwhile would wake nobody.
