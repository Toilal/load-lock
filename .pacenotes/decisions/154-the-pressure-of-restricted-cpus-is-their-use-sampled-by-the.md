---
issue: 154
date: 2026-12-25
paths: ["src/core/sysinfo.ts"]
---
# The pressure of restricted CPUs is their use, sampled by the daemon

**Why**: `/proc/stat` tells how busy the CPUs are whoever uses them, for an affinity and a cpuset alike. The daemon samples it in its sweep, so the figure covers a minute, as the load average does.

**Ruled out**: - The `cpu.pressure` of a cgroup: blind to a sibling cgroup that saturates the same CPUs. - A short measure at each inspection: a build that pauses reads as idle. - The load average per effective core: high when the busy CPUs are others.
