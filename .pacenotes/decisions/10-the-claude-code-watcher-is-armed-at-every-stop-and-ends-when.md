---
issue: 10
date: 2026-12-24
paths: ["src/cli/hook.ts", "src/cli/claude-hooks.ts"]
---
# The Claude Code watcher is armed at every stop, and ends when nothing is waiting

**Why**: Exiting with code 2 is the only way an `asyncRewake` hook wakes an idle session, so a watcher tells of one offer and has to be started again. A session queues during a turn, and turns end with `Stop`. An ordinary session, `claude -p` included, keeps no process and waits for none.

**Ruled out**: - One watcher looping for the whole session: it cannot wake the session without exiting. - A watcher that waits with nothing queued: every session keeps one, and `claude -p` waits for it before exiting.
