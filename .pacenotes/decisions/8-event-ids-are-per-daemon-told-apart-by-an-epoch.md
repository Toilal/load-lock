---
issue: 8
date: 2026-12-24
paths: ["src/core/state.ts", "src/shared/event-cursor.ts", "src/shared/protocol.ts"]
---
# Event ids are per daemon, told apart by an epoch

**Why**: Event ids start again at 1 in each daemon, and `epoch`, the daemon's start time, says which daemon numbered them. The events live in memory only, so ids that carried on after a restart would still point at events that are gone.

**Ruled out**: - A persisted counter: a write per event, for ids whose events are lost anyway. - Comparing the newest id with the cursor: it misses a restart once the new daemon has emitted more events than the cursor. Kept only for daemons that give no epoch.
