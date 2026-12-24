---
issue: 14
date: 2026-12-24
paths: ["src/cli/main.ts"]
---
# `load-lock run` never rejoins a paused request, and keeps only a request named by `--op-key`

**Why**: Rejoining on its own would hide that an offer was missed and that capacity was reserved for nobody meanwhile. A request named by `--op-key` stays, since its id is printed and a later call finds it again; one under a generated key is cancelled, since nobody could.

**Ruled out**: - Rejoining silently, then waiting for the turn. - A stable default op-key derived from the command: two runs of the same command by one agent would share a request.
