---
issue: 195
date: 2026-12-28
paths: ["src/core/budget.ts", "src/core/machine-watch.ts", "src/core/state.ts"]
---
# The auto mode grants by the job's own forecasts, and nothing recommends it yet

**Why**: Decision of the user. A forecast too low can bring the machine down, and 9 runs out of 10 under theirs were not reached when it was built: so only forecasts of the job itself count, with a margin, and nothing recommends the mode. Exception to #192, which holds for a fixed capacity.

**Ruled out**: - Small jobs that pass a big one: it could wait forever. - A forecast from the family: missed by up to 2.56 times. - Weights in the auto mode: a second measure, chosen by hand.
