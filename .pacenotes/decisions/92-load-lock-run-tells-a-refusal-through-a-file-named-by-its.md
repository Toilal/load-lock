---
issue: 92
date: 2026-12-25
paths: ["src/cli/main.ts", "plugins/hermes/tools.py"]
---
# `load-lock run` tells a refusal through a file named by its caller

**Why**: The exit code and the output of `run` are also the command's, so neither can prove that it was refused. A file whose path only the caller has is written by the run alone, and works for a caller of any language and system.

**Ruled out**: - An extra file descriptor: Python does not pass one on Windows. - Exit codes of its own: any code may be the command's. - Dropping the texts in Hermes: the plugin and the CLI are installed separately, so it may call one without the flag.
