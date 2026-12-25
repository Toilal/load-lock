---
issue: 142
date: 2026-12-25
paths: ["src/cli/main.ts", "src/shared/job-output.ts", "plugins/hermes/tools.py"]
---
# load-lock run --capture makes the output file, its caller removes it

**Why**: The rules of the file (place, rights, names, cleaning) stay in the CLI alone. Hermes learns the path from the status file and removes the file, as it alone knows when it was read. A later job removes what nobody read.

**Ruled out**: - Hermes gives its own file as the stdout of the run: the rules would be written twice. - `load-lock run` removes the file: it ends before its caller has read it. - Always capturing: a terminal or a CI job reads stdout.
