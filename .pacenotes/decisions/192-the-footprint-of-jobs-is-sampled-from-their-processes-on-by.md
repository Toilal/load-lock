---
issue: 192
date: 2026-12-26
paths: ["src/core/footprint.ts", "src/core/process-readers.ts", "src/core/proportional-memory.ts", "src/core/footprint-worker.ts", "src/core/daemon.ts"]
replaces: 43-the-footprint-of-jobs-is-sampled-for-the-stats-only-and-off
---
# The footprint of jobs is sampled from their processes, on by default, for the stats only

**Why**: Decision of the user, who wants to know what each job uses on every system. What left the process group is now counted, and the cost was measured on Linux: 0.95% of one core over a job of a minute, start included. Admission still never reads the figures.

**Ruled out**: - A cgroup for each job: Linux alone, and its peak counts the file cache. - A native module: to build for each system. - `smaps_rollup` in every sample: 5 ms for one Node process. - Sampling in the main thread: it would delay permits.
