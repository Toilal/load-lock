---
issue: 220
date: 2026-12-29
paths: ["src/shared/run-job.ts", "src/shared/windows-launcher.ts"]
---
# On Windows a job runs under a launcher that gives it a hidden console

**Why**: Decision of #220. A command without a console has each console program it starts open one of its own, in a window, where its output is lost. Only a process started detached outlives its parent on Windows, and it has no console: so a launcher is detached, and gives the command a hidden one.

**Ruled out**: - `detached` with `windowsHide`: the output is still lost. - `windowsHide` alone: Node ends the job with the MCP server, against the decision of #115. - In a terminal, the command as a plain child of `load-lock run`: Windows ends it with the run, but not all that it started, and its permit is released while they go on.
- The IPC channel of Node to talk with the launcher: the `cmd.exe` that lets it outlive the run in a terminal does not pass it on.
