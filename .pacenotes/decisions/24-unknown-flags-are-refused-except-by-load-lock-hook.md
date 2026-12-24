---
issue: 24
date: 2026-12-24
paths: ["src/cli/args.ts", "src/cli/hook.ts"]
---
# Unknown flags are refused, except by `load-lock hook`

**Why**: A mistyped flag that is ignored runs something else than asked. A hook is called by a harness from a config another version may have written, and a failure there disturbs the session of the agent; `load-lock hook` already ignores an unknown harness or event.

**Ruled out**: - Refusing them on `hook` too: a flag added by a newer copy would make the hooks of an older one fail. - Only warning about an unknown flag: scripts and agents do not read it.
