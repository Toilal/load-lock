---
issue: 79
date: 2026-12-25
paths: ["src/shared/client.ts", "src/mcp/server.ts", "src/adapters/opencode/plugin.ts", "src/cli/main.ts", "plugins/hermes/tools.py"]
---
# A heartbeat never starts a daemon, even after a crash

**Why**: A daemon stopped on purpose must stay stopped while sessions are open, and a client cannot tell that stop from a crash. A daemon that starts gives the untracked permits a fresh lease, so a skipped heartbeat costs them nothing. The accepted limit: after a crash, an idle session with a queued request waits until the next call that starts a daemon, from any agent.

**Ruled out**: Telling a crash from a deliberate stop, with a marker left by `service stop`, so that heartbeats restart a crashed daemon: one more state to keep for a rare case that the next call ends.
