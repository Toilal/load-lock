/**
 * Cline: mcpServers.load-lock in
 * ~/.cline/data/settings/cline_mcp_settings.json (official docs: overridable
 * via CLINE_MCP_SETTINGS_PATH), own rule file in ~/.cline/rules/.
 * MCP-fallback tier: no hooks.
 */
import path from "node:path";
import { FALLBACK_TIER, NO_WAKEUP_NOTE, mcpPart, policyRule, rulePart } from "./parts.js";
import type { HarnessDescriptor } from "./types.js";

export const cline: HarnessDescriptor = {
  id: "cline",
  provides: ["mcp", "policy"],
  mcpSlot: "mcpServers.load-lock",
  parts(c) {
    const root = path.join(c.home, ".cline");
    const settings = c.env.CLINE_MCP_SETTINGS_PATH;
    return [
      mcpPart({
        file: settings?.trim() ? path.resolve(settings) : path.join(root, "data", "settings", "cline_mcp_settings.json"),
        scope: "user",
        root,
        entry: (pkg) => ({ command: pkg.node, args: [pkg.mcp], env: {}, disabled: false, autoApprove: [] }),
        says: (file) => `MCP server "load-lock" (stdio) in ${file}`,
      }),
      rulePart({
        file: path.join(root, "rules", "load-lock.md"),
        scope: "user",
        root,
        text: policyRule(NO_WAKEUP_NOTE("Cline")),
        says: (file) => `global rule file ${file}`,
      }),
    ];
  },
  installNotes: () => [FALLBACK_TIER("Cline"), "restart Cline (or reload the window) to pick up the MCP server"],
};
