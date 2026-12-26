---
issue: 196
date: 2026-12-26
paths: ["src/core/lowering.ts", "src/core/lowering-ways.ts", "src/core/cpu-shortage.ts"]
---
# A job gives way only while the CPU runs short, by the weight of a scope of its own

**Why**: Decision of the user: nothing is changed without a shortage. Between terminals of a systemd desktop nice does nothing; a low `CPUWeight` does, and can be given back. A move changes what counts and limits the memory and tasks of a job, what `systemd-oomd` stops, and what the stop of its first unit reaches. So a job leaves only a plain user unit without limits.

**Ruled out**: - Pressure alone: threads of one program wait for one another. - Moving the job back: its weight is enough. - Lowering what a sandbox started: its pid may be another process of the host.
