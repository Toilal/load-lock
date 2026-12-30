---
issue: 228
date: 2026-12-30
paths: ["src/shared/bash-start.ts", "src/policy/text.ts", "src/shared/attach-pid.ts"]
---
# In Claude Code, heavy work starts in Bash, after attach-pid ties the permit to its shell

**Why**: What `run_with_permit` runs escapes the permission rules and hooks that a person sets on `Bash`. Claude Code judges each command of a line, so a rule applies after `load-lock attach-pid … &&`, even to deny (tried with 2.1.358).

**Ruled out**: - `load-lock run --permit … -- <command>`: Claude Code does not look behind an unknown wrapper; a rule that denies the command does not apply. - A hook that wraps the command: the rules are evaluated on what it returns. - A `bin/` folder in the plugin: it keeps it off claude.ai.
