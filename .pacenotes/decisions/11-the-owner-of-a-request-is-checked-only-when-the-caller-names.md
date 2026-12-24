---
issue: 11
date: 2026-12-24
paths: ["src/core/state.ts", "src/shared/protocol.ts"]
---
# The owner of a request is checked only when the caller names itself

**Why**: Copies of load-lock of different versions share one daemon, and those up to 1.7.4 send no agent id: refusing them would break every claim they make. The agent id and the admin flag are declared by the caller; they prevent mistakes between cooperating agents, which is what the budget is about.

**Ruled out**: - Requiring the agent id. - Withholding offer tokens from `watch "*"`: the OpenCode plugin routes offers to its sessions from it.
