---
issue: 193
date: 2026-12-26
paths: ["src/shared/recognise.ts", "src/shared/project.ts", "src/shared/protocol.ts"]
---
# A job is recognised by the client, from the words of its command and the files of git

**Why**: A command may hold secrets, so the daemon only gets hashes and a masked name. Its paths mean something where the client runs, maybe a container. `git` is never started: the configuration of an untrusted directory can have it run commands, so its files are read, and only name the project.

**Ruled out**: - The daemon recognising: one set of rules, but it would get every command. - `git rev-parse` in a clean environment: it still reads the repository's configuration. - Guessing that an unknown option of a wrapper takes a value: the value could be shown as the tool.
