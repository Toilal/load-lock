---
issue: 117
date: 2026-12-25
paths: ["src/cli/harnesses/omac.ts"]
---
# An omac install removes only the read grants of copies that are gone

**Why**: A harness in the sandbox may still run another copy, through its entries, PATH or a launcher: no list of those is complete, and a wrong guess cuts its hooks and tools off. A grant too many only opens load-lock's own tree. Until then (#89), install replaced the grant of every other copy.

**Ruled out**: Keeping only the grants of copies known to be in use: entries of other projects, wrapper scripts and copies run by a launcher are missed.
