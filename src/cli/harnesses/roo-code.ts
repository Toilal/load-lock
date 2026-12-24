/**
 * Roo Code: project .roo/mcp.json (documented, auto-loaded, shareable), plus
 * every global Roo/Zoo mcp_settings.json that exists, own rule file in
 * ~/.roo/rules/. MCP-fallback tier: no hooks.
 */
import fs from "node:fs";
import path from "node:path";
import type { Package } from "./package.js";
import { FALLBACK_TIER, NO_WAKEUP_NOTE, mcpPart, policyRule, rulePart } from "./parts.js";
import { configHome, type Ctx, type HarnessDescriptor } from "./types.js";

/**
 * Existing global Roo Code / Zoo Code `mcp_settings.json` files (VS Code keeps
 * them in per-extension globalStorage; the extension id changed across
 * roo-cline → roo-code → zoo-code releases, and the editor may be Code,
 * Code - OSS or VSCodium). We merge into every one we FIND; we never create
 * one — if it is absent the user manages the global file via the Roo/Zoo
 * settings UI ("Edit Global MCP") and we write the project file instead.
 */
function globalMcpFiles(c: Ctx): string[] {
  const appData = c.platform === "darwin" ? path.join(c.home, "Library", "Application Support") : configHome(c);
  const out: string[] = [];
  for (const editor of ["Code", "Code - OSS", "VSCodium"]) {
    for (const ext of ["roocode.roo-cline", "RooCodeInc.roo-code", "ZooCodeOrganization.zoo-code"]) {
      const f = path.join(appData, editor, "User", "globalStorage", ext, "settings", "mcp_settings.json");
      if (fs.existsSync(f)) out.push(f);
    }
  }
  return out;
}

const entry = (pkg: Package) => ({ command: pkg.node, args: [pkg.mcp], disabled: false });

export const rooCode: HarnessDescriptor = {
  id: "roo-code",
  aliases: ["roo", "zoo-code", "zoo"],
  provides: ["mcp", "policy"],
  mcpSlot: "mcpServers.load-lock",
  projectScoped: true,
  parts(c) {
    const projectDir = path.join(c.project, ".roo");
    const root = path.join(c.home, ".roo");
    return [
      mcpPart({
        file: path.join(projectDir, "mcp.json"),
        scope: "project",
        root: projectDir,
        entry,
        says: (file) => `MCP server "load-lock" (stdio) in ${file} (project-level; Roo/Zoo auto-loads it)`,
      }),
      rulePart({
        file: path.join(root, "rules", "load-lock.md"),
        scope: "user",
        root,
        text: policyRule(NO_WAKEUP_NOTE("Roo Code")),
        says: (file) => `global rule file ${file}`,
      }),
      ...globalMcpFiles(c).map((file) =>
        mcpPart({ file, scope: "user", keep: true, entry, says: () => `MCP server "load-lock" in existing global ${file}` }),
      ),
    ];
  },
  installNotes: (c) => [
    ...(globalMcpFiles(c).length
      ? []
      : [
          "no global Roo/Zoo mcp_settings.json found — to add the server globally, use " +
            "\"Edit Global MCP\" in the Roo/Zoo MCP settings UI and paste the same stdio entry",
        ]),
    FALLBACK_TIER("Roo Code"),
  ],
};
