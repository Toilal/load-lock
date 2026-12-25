---
issue: 122
date: 2026-12-25
paths: ["src/shared/cancel-waiting.ts", "src/adapters/opencode/plugin.ts", "plugins/hermes/tools.py"]
---
# A session that ends gives up, not cancels, the requests it made under another agent id

**Why**: Sessions can share an agent id, and an `acquire` with the same op key joins the request of another. Only the daemon sees the calls of every process: the session that ends gives its `acquire` up (#69), and the daemon cancels what no other call relies on. A daemon restarted since knows no calls: the request stays, bounded by the hour of a paused one.

**Ruled out**: - Cancelling what the adapter created: another process may have joined it. - Doing so on a daemon or a CLI without `givenUp`: it would cancel for another session.
