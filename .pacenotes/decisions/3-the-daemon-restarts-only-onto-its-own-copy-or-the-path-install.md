---
issue: 3
date: 2026-12-24
paths: ["src/core/daemon.ts"]
---
# The daemon restarts only onto its own copy or the PATH install

**Why**: Only the host's own files decide what the daemon executes: the copy its argv names, or the `load-lock` install on its PATH, whichever is at least the version a client announces. When neither is, it keeps running, `doctor` shows the skew, and `load-lock service restart` from the newer copy moves it.

**Ruled out**: - Restarting onto the newer client's own copy: the location comes from the client. - Restarting anyway onto the same code: it cuts every client off for no newer code.
