---
issue: 115
date: 2026-12-25
paths: ["src/shared/job-output.ts", "src/shared/run-job.ts"]
---
# The output of a job goes to a file of the state dir

**Why**: Pipes need their reader alive, and harnesses kill their MCP server at the end of a session. The tools give the last 16 KiB: a file does not tell its last writes apart, as the pipes do, and a long job would fill the context of the agent. The file's name marks the host and pid namespace, where the pid of the job has a meaning.

**Ruled out**: - A signal handler in the server: nothing handles SIGKILL. - A process per job to read the pipes: one more to watch. - Truncating while the command writes: the end may be lost.
