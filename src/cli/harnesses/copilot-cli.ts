/**
 * Copilot CLI: mcpServers.load-lock (type "local" / stdio) in
 * ~/.copilot/mcp-config.json (the file `copilot mcp add` writes, per its
 * official docs), marked section in the global
 * ~/.copilot/copilot-instructions.md. MCP-fallback tier: its hooks are
 * ecosystem-reported but NOT verified in official docs, so none are installed.
 */
import path from "node:path";
import { skillsIn } from "./entries.js";
import { mcpPart, sectionPart } from "./parts.js";
import type { HarnessDescriptor } from "./types.js";

export const copilotCli: HarnessDescriptor = {
  id: "copilot-cli",
  aliases: ["copilot"],
  provides: ["mcp", "policy"],
  mcpSlot: "mcpServers.load-lock",
  parts(c) {
    const root = path.join(c.home, ".copilot");
    return [
      mcpPart({
        file: path.join(root, "mcp-config.json"),
        scope: "user",
        root,
        entry: (pkg) => ({ type: "local", command: pkg.node, args: [pkg.mcp], env: {}, tools: ["*"] }),
        says: (file) => `MCP server "load-lock" (type: local / stdio) in ${file}`,
      }),
      sectionPart({
        file: path.join(root, "copilot-instructions.md"),
        scope: "user",
        root,
        note: "Copilot CLI hook support is ecosystem-reported but NOT verified in official docs — load-lock installs no hooks here; there is no idle wakeup. You discover offers at your next tool call or via a bounded wait.",
      }),
    ];
  },
  scanElsewhere: (c) => skillsIn(path.join(c.project, ".github", "skills"), "project"),
  installNotes: () => [
    "tier: MCP fallback — Copilot CLI hooks are ecosystem-reported but not verified in official docs; " +
      "we install none, so there is no idle wakeup — offers surface at tool boundaries",
    "verify with `copilot mcp list` (or `/mcp` inside Copilot CLI)",
  ],
};
