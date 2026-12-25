---
issue: 43
date: 2026-12-25
paths: ["src/core/footprint.ts", "src/core/daemon.ts"]
---
# The footprint of jobs is sampled for the stats only, and off by default

**Why**: Decision of the user: the prototype is delivered, off by default, and turned on through `configure`. Figures of real jobs tell whether admission could one day rest on a measured cost. They are samples of the process group, for the stats only: admission never reads them.

**Ruled out**: - On by default: the figures miss what leaves the group, as containers, and macOS is not verified. - A cgroup for each job: exact, but it needs a delegated hierarchy, which containers do not give. - The proportional share of memory (PSS): shared pages would count once, but its read is slower.
