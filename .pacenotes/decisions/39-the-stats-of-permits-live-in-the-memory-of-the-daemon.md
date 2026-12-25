---
issue: 39
date: 2026-12-25
paths: ["src/core/stats.ts", "src/core/state.ts"]
---
# The stats of permits live in the memory of the daemon

**Why**: The figures help to choose a capacity and give a queued agent an idea of its wait: those of the running daemon are enough. A file would have to be read by every later version, and by older daemons on the same state dir.

**Ruled out**: - A history file: one more format under the cross-version promise. - Counting a job found dead at a restart: when it ended is not known.
