---
issue: 174
date: 2026-12-25
paths: ["src/core/sysinfo.ts"]
---
# The load average of a host never counts in its container

**Why**: The mount of lxcfs on `/proc/stat`, or CPU numbers the kernel would not give, tell a container for sure; fewer CPUs than the host has may be offline ones. When lxcfs lists as many CPUs as the quota, on cgroup v2, their figures are not those of the CPUs where the container works. Not measured reads as moderate, with a note: low or high would be a claim.

**Ruled out**: - The load average of the container: nothing tells whether lxcfs runs with that view. - An `unknown` pressure: older clients know three values.
