---
issue: 5
date: 2026-12-24
paths: ["src/shared/validate.ts", "src/shared/protocol.ts", "src/core/daemon.ts"]
---
# RPC params are checked by a dependency-free validator

**Why**: The daemon and the CLI load only `node:` modules, which keeps their start fast and leaves them no dependency that can break. Unknown keys are refused only in `configure.changes`, where they mean a lost setting; elsewhere they are ignored, since copies of different versions share one daemon.

**Ruled out**: - zod schemas: a dependency loaded by the daemon and by every CLI call. - Strict params on every RPC: an older daemon would refuse a newer client's additive fields. - Converting numbers sent as strings: it hides a client's bug.
