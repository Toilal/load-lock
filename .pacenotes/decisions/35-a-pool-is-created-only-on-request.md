---
issue: 35
date: 2026-12-24
paths: ["src/core/state.ts", "src/cli/main.ts", "src/shared/configure.ts"]
---
# A pool is created only on request

**Why**: A mistyped name made a pool that nobody used, while the capacity meant for another stayed as it was. The error names `create`, so that one more call does what was meant.

**Ruled out**: - Creating on first use, with a warning: agents and scripts do not read it. - Letting copies of earlier versions create without `create`: the daemon cannot tell their typos from their pools.
