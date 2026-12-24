/**
 * Gemini CLI: mcpServers.load-lock in ~/.gemini/settings.json, marked section
 * in ~/.gemini/GEMINI.md. MCP-fallback tier: no hooks and no async push (no
 * idle wakeup), offers surface at tool boundaries.
 */
import path from "node:path";
import { FALLBACK_TIER, NO_WAKEUP_NOTE, mcpPart, sectionPart } from "./parts.js";
import type { HarnessDescriptor } from "./types.js";

export const geminiCli: HarnessDescriptor = {
  id: "gemini-cli",
  aliases: ["gemini"],
  provides: ["mcp", "policy"],
  mcpSlot: "mcpServers.load-lock",
  parts(c) {
    const root = path.join(c.home, ".gemini");
    return [
      mcpPart({
        file: path.join(root, "settings.json"),
        scope: "user",
        root,
        // The presence of `command` selects the stdio transport.
        entry: (pkg) => ({ command: pkg.node, args: [pkg.mcp] }),
        says: (file) => `MCP server "load-lock" (stdio) in ${file}`,
      }),
      sectionPart({ file: path.join(root, "GEMINI.md"), scope: "user", root, note: NO_WAKEUP_NOTE("Gemini CLI") }),
    ];
  },
  installNotes: () => [FALLBACK_TIER("Gemini CLI"), "restart Gemini CLI to pick up the MCP server"],
};
