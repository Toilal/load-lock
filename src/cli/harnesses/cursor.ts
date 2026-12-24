/**
 * Cursor (hooks v1, documented at https://cursor.com/docs/hooks — no longer
 * beta). Everything is project-level under --project/.cursor/:
 *  - mcp.json: mcpServers.load-lock stdio entry
 *  - hooks.json: { version: 1, hooks: { stop: [ ... ] } } — FLAT entries
 *    ({type:"command", command}); {"followup_message":...} continuation = idle
 *    wakeup.
 *  - rules/load-lock.mdc: our own Always-apply rule.
 * Contract-tested against the documented hooks JSON; not live-verified.
 */
import path from "node:path";
import { mcpServersIn, readJson, sameFile } from "./entries.js";
import { hooksPart, mcpPart, policyRule, rulePart } from "./parts.js";
import type { HarnessDescriptor } from "./types.js";

/** YAML frontmatter with alwaysApply: true — plain .md is ignored by Cursor. */
const RULE = `---\nalwaysApply: true\n---\n${policyRule(
  "When you are queued and idle, a load-lock stop hook wakes you: Cursor auto-submits a follow-up message telling you which offer_token to claim. Claim it immediately (it expires) and start your heavy work right away.",
)}`;

export const cursor: HarnessDescriptor = {
  id: "cursor",
  provides: ["mcp", "hooks", "policy"],
  hooks: ["stop:stop"],
  mcpSlot: "mcpServers.load-lock",
  projectScoped: true,
  parts(c) {
    const place = { scope: "project" as const, root: path.join(c.project, ".cursor") };
    return [
      mcpPart({
        ...place,
        file: path.join(place.root, "mcp.json"),
        entry: (pkg) => ({ command: pkg.node, args: [pkg.mcp] }),
        says: (file) => `MCP server "load-lock" (stdio) in ${file} (project-level)`,
      }),
      hooksPart({
        ...place,
        file: path.join(place.root, "hooks.json"),
        harness: "cursor",
        defaults: { version: 1 }, // required positive integer per docs
        hooks: (command) => ({ stop: [{ type: "command", command: command("stop") }] }),
        says: (file) => `stop hook in ${file} (hooks v1, project-level)`,
      }),
      rulePart({
        ...place,
        file: path.join(place.root, "rules", "load-lock.mdc"),
        text: RULE,
        says: (file) => `Always-apply rule file ${file} (.cursor/rules, survives compaction)`,
      }),
    ];
  },
  scanElsewhere(c) {
    const file = path.join(c.home, ".cursor", "mcp.json");
    // Install writes there only when the home directory is the project.
    if (sameFile(file, path.join(c.project, ".cursor", "mcp.json"))) return [];
    return mcpServersIn(file, "mcpServers", "user", readJson(file)).map((i) => ({ ...i, owner: "other" }));
  },
  installNotes: () => [
    "tier: MCP + stop-hook wakeup — the stop hook returns {\"followup_message\":...} so Cursor continues " +
      "the session when a load-lock offer arrives; contract-tested against the documented Cursor hooks " +
      "JSON (https://cursor.com/docs/hooks), not live-verified",
    "restart Cursor (or reload the window) to pick up the MCP server and hooks",
  ],
};
