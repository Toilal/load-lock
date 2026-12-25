---
issue: 22
date: 2026-12-24
paths: ["src/cli/harnesses/entries.ts", "src/cli/harnesses/parts.ts", "src/cli/harnesses/omac.ts"]
---
# An entry is load-lock's by the shape an installer writes, not by its name or copy

**Why**: Uninstall removes what any copy installed, a moved or deleted one included, and nothing the user added: only the shape an installer writes tells them apart. A file left empty goes with its directory, up to the harness's own one; those above, such as `~/.config`, belong to every program. An omac read grant on a git checkout of load-lock is the user's (#117): install never writes one.

**Ruled out**: - By name: the docs have users register `npx … mcp` as `load-lock`. - By the running copy's path: a moved install's hooks stay, broken. - A record of what was written: older installs have none.
