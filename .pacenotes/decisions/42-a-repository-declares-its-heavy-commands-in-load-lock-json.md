---
issue: 42
date: 2026-12-25
paths: ["src/shared/heavy-commands.ts", "src/cli/hook.ts", "src/adapters/opencode/plugin.ts", "plugins/hermes/tools.py", ".load-lock.json"]
---
# A repository declares its heavy commands in .load-lock.json, which is not trusted

**Why**: The user chose a plain JSON file of its own at the root. Whoever wrote the repository wrote it, so it is not trusted: agents get its entries as data, one bounded JSON line each, an error never quotes it, and it runs and configures nothing. #12 and #77 keep the text of other agents out of a brief; this is text of the repository the session works in, like its instructions file.

**Ruled out**: A reader in the Hermes plugin: its bounds would drift from the CLI's.
