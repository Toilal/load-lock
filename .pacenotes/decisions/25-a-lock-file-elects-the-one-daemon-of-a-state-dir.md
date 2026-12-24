---
issue: 25
date: 2026-12-24
paths: ["src/core/daemon.ts", "src/core/daemon-lock.ts"]
---
# A lock file elects the one daemon of a state dir

**Why**: Probing, unlinking and binding a socket is not atomic, so the socket cannot elect a daemon. A file created exclusively can, and it tells a daemon that it lost the state dir. One state dir therefore has one daemon, even for two sockets.

**Ruled out**: - The socket probe alone: two starters both pass it. It stays for earlier versions, which take no lock. - `flock`: it needs a compiled dependency. - Staleness by age: a suspended machine would lose the lock.
