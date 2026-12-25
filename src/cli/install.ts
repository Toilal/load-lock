/**
 * `load-lock install --harness <id>` / `uninstall`: wires load-lock into a
 * harness, and out of it. What each harness gets is in its descriptor
 * (`src/cli/harnesses/`), which `setup` and `doctor` read too.
 *
 * Everything here MERGES into existing files; unrelated user config is never
 * touched. Uninstall removes what an install of any copy wrote, nothing else.
 */
import fs from "node:fs";
import { AGENT_TOOLS } from "../policy/text.js";
import { findHarness } from "./harnesses/index.js";
import { packageOf } from "./harnesses/package.js";
import { configsOf, integrationsOf } from "./harnesses/scan.js";
import { HARNESSES, ctxOf, type HarnessOptions } from "./harnesses/types.js";
import { ConfigFileError } from "./md-section.js";

export interface InstallOptions extends HarnessOptions {
  harness: string;
  project: string;
  json?: boolean;
  binDir?: string; // dist/ of the copy to install
  /** Read and merge every config, refusing as an install would, but write nothing. */
  check?: boolean;
}

export interface UninstallOptions {
  harness: string;
  project: string;
}

/** Returns what the user still has to do by hand. */
export async function installCommand(opts: InstallOptions): Promise<string[]> {
  const pkg = packageOf(opts.binDir);
  if (!fs.existsSync(pkg.mcp)) {
    throw new Error(`compiled entry not found at ${pkg.mcp} — run \`npm run build\` inside the load-lock package first`);
  }
  if (!opts.harness) throw new Error(`install: --harness <${[...HARNESSES, "generic"].join("|")}> is required`);

  const d = findHarness(opts.harness);
  if (!d) {
    // generic: print an MCP stdio snippet for any MCP-capable harness
    process.stdout.write(
      `\nAdd this MCP stdio server to your harness's MCP config:\n\n` +
        `  name: load-lock\n  command: ${pkg.node}\n  args: [${JSON.stringify(pkg.mcp)}]\n\n` +
        `Tools: ${AGENT_TOOLS.join(", ")}.\n` +
        `Then make sure your harness instructions tell agents to use it (see docs/AGENT_GUIDE.md).\n\n`,
    );
    return [];
  }

  const c = ctxOf(opts);
  const instead = d.installInstead?.(c, pkg, opts);
  const writes = instead ? [instead] : d.parts(c).map((p) => p.prepare(pkg, opts));
  if (opts.check) return [];
  const notices: string[] = [];
  const actions = writes.flatMap((write) => write(notices));
  if (!instead) actions.push(...(d.installNotes?.(c, pkg) ?? []));
  if (!opts.json) process.stdout.write([`\nload-lock installed for ${opts.harness}:`, ...[...actions, ...notices].map((a) => "  - " + a), "\n"].join("\n"));
  return notices;
}

/** Returns false when a config file could not be used and was left as it is. */
export async function uninstallCommand(opts: UninstallOptions): Promise<boolean> {
  const d = findHarness(opts.harness);
  if (!d) throw new Error(`uninstall: unknown harness "${opts.harness}"`);
  const c = ctxOf(opts);
  const actions: string[] = [];
  const left: string[] = [];
  const leftFiles = new Set<string>();
  for (const part of d.parts(c)) {
    try {
      actions.push(...part.remove());
    } catch (e) {
      if (!(e instanceof ConfigFileError)) throw e;
      leftFiles.add(e.file);
      left.push(`${e.message}. Fix it and run this again, or remove any load-lock entry from it by hand`);
    }
  }
  if (actions.length === 0 && left.length === 0) actions.push("nothing to remove");
  const configs = configsOf(d, c);
  for (const i of integrationsOf(d, c)) {
    if (i.owner === "other" && configs.includes(i.file) && !leftFiles.has(i.file)) actions.push(`kept ${i.detail} in ${i.file}: not written by load-lock install, remove it by hand if you want to`);
  }
  actions.push(...(d.uninstallNotes?.(c) ?? []));
  process.stdout.write(left.length ? `\nload-lock uninstall for ${opts.harness} is incomplete:\n` : `\nload-lock uninstalled for ${opts.harness}:\n`);
  for (const a of [...actions, ...left]) process.stdout.write("  - " + a + "\n");
  process.stdout.write("\n");
  return left.length === 0;
}
