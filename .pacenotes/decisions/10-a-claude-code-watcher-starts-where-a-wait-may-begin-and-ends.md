---
issue: 10
date: 2026-12-24
paths: ["src/cli/hook.ts", "src/cli/claude-hooks.ts"]
---
# A Claude Code watcher starts where a wait may begin, and ends when nothing is waiting

**Why**: Exiting with code 2 is the only way an `asyncRewake` hook wakes a session, so a watcher tells of one offer and is started again where a wait may begin: `acquire`, `rejoin`, the end of a turn. An ordinary session keeps no process. `claude -p` with one prompt waits for its background hooks but is no longer woken by them, so it has none.

**Ruled out**: - One watcher looping for the whole session: it cannot wake without exiting. - A watcher with nothing queued: every session keeps one. - `Stop` alone: an offer that expires during the turn is never told.
