---
issue: 37
date: 2026-12-25
paths: ["src/cli/args.ts", "src/cli/main.ts", "src/cli/doctor.ts"]
---
# The exit codes tell what to do next, and doctor fails only without a daemon

**Why**: A script must tell "later" (68), "no longer usable, start over" (69) and a fault (64, 65, 70) apart without reading text. `run` follows the shell; `wait --job` exits 0 since the daemon does not know the job's code; most `doctor` warnings stop nothing.

**Ruled out**: - 65 when `run` cannot start: it reads as a refusal of the daemon. - `doctor` failing on any warning: a working machine would fail for good.
