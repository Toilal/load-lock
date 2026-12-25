---
issue: 146
date: 2026-12-25
paths: ["src/core/daemon.ts", "src/shared/protocol.ts", "src/cli/main.ts"]
---
# A request nobody can name again is cancelled when its client is gone

**Why**: A request keeps its place so that its agent finds it again by its op key. Nobody has the key that `load-lock run` generated once the run is gone, and the run cannot cancel it when the daemon answers nothing: only the daemon can, told so by the `acquire` itself.

**Ruled out**: - Cancelling the request of any client that disconnects: a dropped connection would cost the place in the queue (#26). - Recognising generated keys by their form in the daemon: any agent may use such a key, and the form belongs to the CLI.
