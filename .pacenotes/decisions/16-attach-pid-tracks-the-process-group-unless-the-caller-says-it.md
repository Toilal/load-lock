---
issue: 16
date: 2026-12-24
paths: ["src/core/daemon.ts", "src/shared/attach-pid.ts", "src/mcp/server.ts"]
---
# attach_pid tracks the process group unless the caller says it outlives the job

**Why**: An attached job started without job control shares the process group of what launched it, possibly the harness, and a permit tied to that group would never be released. Only the caller knows which groups outlive the job, so it names them, and a pid sent without that list is tracked alone, as clients of earlier versions expect. The daemon sees by itself one more such group: one whose leader, or the parent of the pid, still runs in it, like a shell that a harness keeps open.

**Ruled out**: - Always tracking the group: a permit held for as long as the harness runs is worse than one released early. - The daemon alone finding the harness among the pid's ancestors: the background jobs that need the group are often orphans.
