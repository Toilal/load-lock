---
issue: 28
date: 2026-12-25
paths: ["package.json", "src/adapters/opencode/plugin.ts", "src/adapters/opencode/tui.tsx"]
---
# @opencode/plugin is a development dependency, imported for its types only

**Why**: OpenCode hands its own `@opencode/plugin` to the plugins it loads, and `define` returns its argument unchanged, so load-lock needs the types only. As a dependency it brought more than 250 packages, with their advisories and Node constraints, into every install.

**Ruled out**: - An optional peer dependency: npm users would be told about a package they never need. - A copy of the types in the repository: it would drift from the OpenCode version the code is checked against.
