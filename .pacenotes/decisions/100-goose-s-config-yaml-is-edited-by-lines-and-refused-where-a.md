---
issue: 100
date: 2026-12-25
paths: ["src/cli/harnesses/goose.ts", "src/cli/harnesses/yaml-lines.ts"]
---
# Goose's config.yaml is edited by lines, and refused where a line is not understood

**Why**: A YAML library would be a new dependency, and writing through one loses the user's comments and layout. An edit by lines is safe only when each line around it is understood. An entry of the user's that install cannot replace still works for Goose: `setup` lists it, but `setup --yes` and `doctor` do not treat it as broken.

**Ruled out**: - Refusing a list of known bad forms: each one left out gives a broken file. - Editing flow-style values too.
