---
issue: 3
date: 2026-12-24
paths: ["src/core/daemon.ts", "src/shared/transport.ts", "src/cli/install.ts"]
---
# Sandboxes get a socket of their own

**Why**: A sandbox is given one directory, `<state dir>/sandbox`, that holds a socket and nothing else. The state files stay host-only, and what is announced through that socket (version, package root) is ignored, while host clients keep the handshake on the main socket.

**Ruled out**: - Moving the main socket into its own directory: copies of other versions would look for it at the former path and start a second daemon. - Granting the socket file alone: its inode changes at each daemon start, so a mount on it goes stale.
