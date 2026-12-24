---
issue: 4
date: 2026-12-24
paths: ["src/shared/permissions.ts", "src/core/daemon.ts"]
---
# The state dir is the user's alone, a group is let in by choice

**Why**: The daemon serves one user, and its journal holds that user's permits. `LOAD_LOCK_SOCKET_MODE=0660` opens the sockets and their directories (`0710`) to the group, never the files. An existing state dir the user named keeps its mode, since it may serve other purposes.

**Ruled out**: - Any other socket mode: it would open the sockets too wide, or close them. - Directories left `0700` with `0660` sockets: the group could not reach them. - A process-wide umask: it covers neither the clients nor what an earlier start left.
