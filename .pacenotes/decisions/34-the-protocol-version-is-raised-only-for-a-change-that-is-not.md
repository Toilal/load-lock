---
issue: 34
date: 2026-12-24
paths: ["src/shared/protocol.ts", "src/shared/version.ts"]
---
# The protocol version is raised only for a change that is not additive

**Why**: Copies of different versions share one daemon, so a difference must not stop them from talking. New methods, fields and codes show by themselves: an absent one tells an older daemon. The version is left for what they cannot tell, and `doctor` then shows a difference that means something.

**Ruled out**: - Raising it at each addition: every daemon one release behind would be reported twice, by its package version and by this one. - Refusing to talk across versions: the work would stop on a machine where one harness is updated before another.
