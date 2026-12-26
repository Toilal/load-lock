---
issue: 194
date: 2026-12-26
paths: ["src/shared/protocol.ts", "src/core/daemon.ts", "src/cli/main.ts", "plugins/hermes/tools.py"]
---
# Every job is shown to the person at the terminal, to agents only their own, to sandboxes nothing learnt

**Why**: The person at the machine needs to see what runs and what was learnt. An agent does not: the names tell what the others work on. For the same reason, `load-lock run` without `--reason` gives the name of its job, not its command.

**Ruled out**: - Jobs in `status` for all: each agent would read them at each call. - Refusing them on the main socket: an agent with a shell can read the state dir anyway.
