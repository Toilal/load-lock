---
issue: 213
date: 2026-12-28
paths: ["src/core/state.ts", "src/core/budget.ts"]
---
# A turn given is kept: acquire refuses a heavier command, a start is only warned

**Why**: An agent that holds a permit or an offer would lose it if its request went back to the queue, and a started job would be killed if its start were refused. So `acquire` refuses the new command and changes nothing, and a start goes on with a warning, the job counting at its own forecast.

**Ruled out**: - Putting the request back in the queue. - Refusing `start_job` or `attach_pid`: the process runs already. - Counting a shortage of the machine: it holds back new turns, and this one is given.
