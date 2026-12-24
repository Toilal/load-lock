---
issue: 35
date: 2026-12-24
paths: ["src/core/state.ts", "src/shared/wait-turn.ts"]
---
# A state change keeps its pair of events

**Why**: Clients of earlier versions share the daemon and wait on these events by name: an expired offer gives `offer_expired` then `paused`, a decline `declined` then `paused`, a rejoin `rejoined` then `queued`.

**Ruled out**: - One event per transition with a cause field: an older client would miss the one it waits for.
