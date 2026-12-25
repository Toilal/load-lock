---
issue: 41
date: 2026-12-25
paths: ["src/core/sysinfo.ts", "src/cli/doctor.ts"]
---
# The suggested capacity follows the size of the machine, and is never applied

**Why**: Decision of the user: one unit for each 8 effective cores and each 8 GiB of effective memory, the scarcer deciding, rounded down, at least 1. The size of a machine rarely changes, so the figure is stable. It is a rule of thumb: `doctor` gives a gap as information. Completed by #190, also a decision of the user: the memory installed is what counts, and the system reports a little less, so up to 7% short of a multiple of 8 GiB counts as that multiple. The cores and a cgroup memory limit are exact, without tolerance. Its review reads this as the next multiple only, since 7% of a large memory is more than 8 GiB, and takes a total memory below that of the host, as lxcfs shows it, for a limit.

**Ruled out**: - A figure that follows the load: it lags, and the figure would swing. - Applying it by itself: admission would be less predictable for agents. - A warning of `doctor`: a capacity chosen on purpose would be a problem for good.
