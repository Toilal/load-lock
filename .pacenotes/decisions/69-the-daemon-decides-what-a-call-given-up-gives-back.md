---
issue: 69
date: 2026-12-25
paths: ["src/core/daemon.ts", "src/shared/client.ts", "src/shared/protocol.ts"]
---
# The daemon decides what a call given up gives back

**Why**: A client counts its own calls only, so it cannot tell whether another connection of the agent has the permit too. The daemon counts the calls told of each request: it releases what nobody relies on, and offers the permit again when the request is still wanted, which keeps its turn.

**Ruled out**: - One message for all the calls of a client: a call that joined the request of another would say nothing, and a permit both gave up would stay held. - Giving back to a daemon without `counted`: it would take the permit from another client.
