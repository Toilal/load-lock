---
issue: 76
date: 2026-12-25
paths: ["plugins/hermes/tools.py"]
---
# A Hermes session ends at its finalization, and renews a quiet permit for 4 hours at most

**Why**: Hermes calls `on_session_end` at the end of every turn, which a build and a queued request may outlive. `on_session_finalize` tells the real end, but never comes for cron runs and some subagents: 4 hours is the bound of the Claude Code watcher. A session that holds nothing is renewed for 15 minutes only, since each renewal starts a process.

**Ruled out**: - No bound for a permit marked as started: one never released would last as long as the Hermes process.
