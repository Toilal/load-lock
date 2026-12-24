---
issue: 19
date: 2026-12-24
paths: ["src/tools/table.ts", "src/mcp/server.ts", "src/adapters/opencode/plugin.ts", "plugins/hermes/schemas.py"]
---
# The agent tools are one table, in a subset of JSON Schema

**Why**: Two surfaces written by hand drifted. One table holds names, parameters and handlers; an adapter brings the identity of its session, its wakeups and its rendering. OpenCode takes JSON Schema as it is and MCP turns it into zod, so the table needs no dependency.

**Ruled out**: - zod in the table: OpenCode would load it only to turn it back into JSON Schema. - Generating the Hermes schemas: that plugin ships without a build, so a test compares its copy.
