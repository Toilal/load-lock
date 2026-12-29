---
issue: 220
date: 2026-12-29
paths: ["src/shared/run-job.ts", "src/shared/windows-launcher.ts"]
---
# On Windows a job runs under a launcher that gives it a hidden console

**Why**: Decision of #220. A command without a console has each console program it starts open one of its own, in a window, where its output is lost. Only a process started detached outlives its parent on Windows, and it has no console: so a launcher is detached, and gives the command a hidden one.

**Ruled out**: - `detached` with `windowsHide`: the output is still lost. - `windowsHide` alone: Node ends the job with the MCP server, against the decision of #115. - The launcher in a terminal too: detached, it could not write there.
