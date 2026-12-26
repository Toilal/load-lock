---
issue: 194
date: 2026-12-26
paths: ["src/core/learnt.ts", "src/core/stats.ts", "src/core/persist.ts"]
replaces: 39-the-stats-of-permits-live-in-the-memory-of-the-daemon
---
# What each job needs is learnt on disk, the waits and holds of permits stay in memory

**Why**: A forecast needs runs of several days, which a restart would forget. The figures of the running daemon are enough to choose a capacity. The runs are kept, not the forecast, so that how it is made can change without converting the file, and `explain` can show them.

**Ruled out**: - Storing the forecast alone: nothing to explain, nor to split between two variants. - Dropping the jobs learnt under other recognition rules: a copy that has them may still run.
