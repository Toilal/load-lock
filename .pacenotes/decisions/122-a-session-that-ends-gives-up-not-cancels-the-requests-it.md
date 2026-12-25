---
issue: 122
date: 2026-12-25
paths: ["src/core/daemon.ts", "src/shared/protocol.ts", "src/shared/cancel-waiting.ts", "src/adapters/opencode/plugin.ts", "plugins/hermes/tools.py"]
---
# A session that ends gives up, not cancels, the requests it made under another agent id

**Why**: Sessions can share an agent id, and an `acquire` with the same op key, or a `rejoin`, joins the request of another. Only the daemon sees the calls of every process: each call names its session, the end of one takes back its own calls, and the daemon cancels what no other call relies on. After a restart it knows no earlier call: the request stays, bounded by the hour of a paused one.

**Ruled out**: - Cancelling what the adapter created: another process may have joined it. - Counting the calls in the adapter: it misses other processes and daemon restarts. - Asking a daemon or a CLI that does not know of sessions: it would cancel for all.
