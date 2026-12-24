---
issue: 26
date: 2026-12-24
paths: ["src/core/daemon.ts", "src/shared/client.ts"]
---
# A client that disconnects loses its wait, not its place

**Why**: An agent that reconnects should find its request where it was, so only the wait ends with the connection. A grant whose answer reaches nobody is released, provided the call made the request and no other client was told of it.

**Ruled out**: - Cancelling the request on disconnection: a dropped connection would cost the place in the queue. - Releasing an undelivered grant of an earlier request: that request is the agent's, which gets the permit by asking again.
