---
issue: 77
date: 2026-12-25
paths: ["src/shared/pool-names.ts", "src/shared/validate.ts", "src/cli/hook.ts", "src/adapters/opencode/plugin.ts", "plugins/hermes/tools.py"]
---
# A brief names a pool only in the form asked of new ones

**Why**: Agents choose the pool names, and a brief needs only fixed text, numbers and names of a restricted form. The form is asked of a new pool only: refusing a stored name would drop a pool in use. The briefs check the name again, since the daemon may be older.

**Ruled out**: - Renaming the stored pools: requests and scripts name them. - Cleaning a name for the brief: it is still another agent's text.
