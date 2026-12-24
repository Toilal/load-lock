---
issue: 6
date: 2026-12-24
paths: ["src/core/persist.ts"]
---
# Persisted state is not fsynced

**Why**: The journal is rewritten at every operation and at every sweep, so an fsync there would cost a disk flush each time. A power cut can leave a truncated file; the daemon now handles a damaged file at start, keeps it aside and says so.

**Ruled out**: - fsync of the file and its directory before each rename: a flush per operation, for a loss that is rare and reported. - fsync of `config.json` alone: two durability rules for one state dir.
