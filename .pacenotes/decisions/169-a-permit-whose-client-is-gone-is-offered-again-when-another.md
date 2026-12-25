---
issue: 169
date: 2026-12-25
paths: ["src/core/daemon.ts"]
---
# A permit whose client is gone is offered again when another call waits for it

**Why**: Completes #26 and #69. The client that was granted the permit is gone, and the call that still relies on the request does not know of it: held, the permit serves nobody until its start deadline, which ends the request. Offered again, it wakes the agent and the request keeps its turn.

**Ruled out**: - Releasing the permit: the request belongs to the other call, which would lose it. - Offering it again when another call was told of the permit: its token would be refused.
