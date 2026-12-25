---
issue: 126
date: 2026-12-25
paths: ["src/dashboard/feed.ts", "src/cli/top.ts", "src/adapters/opencode/plugin.ts", "src/shared/cancel-waiting.ts", "plugins/hermes/dashboard/plugin_api.py", "plugins/hermes/tools.py"]
---
# A dashboard or the end of a session never starts a daemon, load-lock top included

**Why**: A daemon stopped on purpose must stay stopped until a tool call or a command needs it, and looking at the budget needs none. `load-lock top` started by hand follows the same rule as a panel left open, so that a dashboard never changes what it shows; it says how to start a daemon. An action from a dashboard is a command of the user, and may start one.

**Ruled out**: Letting `load-lock top` start a daemon when it opens and not afterwards: one more rule to explain, for a daemon that shows nothing until an agent uses it.
