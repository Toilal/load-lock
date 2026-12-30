---
issue: 222
date: 2026-12-30
paths: ["src/shared/command-check.ts", "src/shared/command-parts.ts", "src/cli/claude-hooks.ts"]
---
# A heavy command without a permit is refused before it starts, and whatever cannot be told starts

**Why**: An agent that had the policy in its context ran two test suites without a permit, and a reminder comes once the work has started. The budget stays cooperative: a command is refused only when it is declared or its own runs were heavy, and starts whenever that cannot be told.

**Ruled out**: - Judging an unknown command afterwards: the hook gets its duration only, so waiting for a CI would look heavy (#223). - Opening subshells for the ids of the jobs too: what was learnt of such lines would be lost.
