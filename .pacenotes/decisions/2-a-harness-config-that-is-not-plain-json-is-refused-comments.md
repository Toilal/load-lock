---
issue: 2
date: 2026-12-24
paths: ["src/cli/md-section.ts", "src/cli/install.ts", "src/cli/setup.ts"]
---
# A harness config that is not plain JSON is refused, comments included

**Why**: Rewriting a config with comments through JSON.parse / JSON.stringify would lose them, and the installers must never destroy what the user wrote. The refusal names the file and the parse error, and prints the entry to add by hand.

**Ruled out**: parsing JSONC and writing plain JSON (the comments are lost); a comment-preserving JSONC editor (a new dependency for one edit per harness); a backup beside the rewritten file (the harness would still run on a config that lost the user's content).
