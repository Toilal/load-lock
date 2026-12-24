---
issue: 4
date: 2026-12-24
paths: ["src/shared/permissions.ts", "src/core/daemon.ts"]
---
# The state dir is the user's alone, a group is let in by choice

**Why**: The daemon serves one user, and its journal holds that user's permits. `LOAD_LOCK_SOCKET_MODE=0660` opens the sandbox socket and its directories (`0710`) to the group: what the main socket carries is trusted, so it stays the user's, as do the files. An existing state dir the user named keeps its mode, since it may serve other purposes.

**Ruled out**: - Opening the main socket too: a client's hints there are believed. - Directories left `0700` with a `0660` socket: the group could not reach it. - A process-wide umask: it covers neither the clients nor what an earlier start left.
