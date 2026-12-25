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
import { UsageError } from "./args.js";
import { findInstalledCopies } from "./copies.js";
import { DESCRIPTORS, findHarness } from "./harnesses/index.js";
import { runningPackage, type Package } from "./harnesses/package.js";
import { configsOf, copiesRunBy, integrationsOf } from "./harnesses/scan.js";
import { HARNESSES, ctxOf, type HarnessDescriptor, type HarnessOptions, type OpenCodePin, type PrepareOptions } from "./harnesses/types.js";
import { ConfigFileError } from "./md-section.js";

export interface InstallOptions extends HarnessOptions {
  harness: string;
  project: string;
  /** Read and merge every config, refusing as an install would, but write nothing. */
  check?: boolean;
}

export interface UninstallOptions {
  harness: string;
  project: string;
}

/** The value of `--pin`, refused when wrong even for a harness that does not use it. */
export function pinFrom(value: string | undefined): OpenCodePin | undefined {
  if (value === undefined || value === "path" || value === "version" || value === "none") return value;
  throw new UsageError(`install: --pin must be path, version or none (got "${value}")`);
}

/** What `--json` prints. */
export interface InstallReport {
  /** The harness by its own name, not the alias given. */
  harness: string;
  action: "install" | "uninstall";
  /** What was done and what the user still has to do. */
  steps: string[];
}

export interface Outcome {
  report: InstallReport;
  /** The report for humans. */
  text: string;
  /** The steps left to the user, because a file of the harness could not be edited. */
  manual: string[];
  /** False when a config file could not be used and was left as it is. */
  complete: boolean;
}

const GENERIC = "generic";
const HERMES_README = "https://github.com/aron98/load-lock/blob/main/plugins/hermes/README.md";

/** Throws a UsageError with the valid names when there is no such harness; `extra` are names beside those of the descriptors. */
function harnessOf(action: InstallReport["action"], name: string, extra: string[] = []): HarnessDescriptor | undefined {
  const d = findHarness(name);
  if (d || extra.includes(name)) return d;
  const problem =
    name === ""
      ? "--harness is required"
      : name === "hermes"
        ? `the Hermes plugin is not managed by this command, see ${HERMES_README}`
        : `unknown harness "${name}"`;
  throw new UsageError(`${action}: ${problem} (valid: ${[...HARNESSES, ...extra].join(", ")})`);
}

function listed(title: string, steps: string[]): string {
  return [`\n${title}:`, ...steps.map((s) => `  - ${s}`), ""].join("\n");
}

/** The MCP stdio server to register by hand in a harness without an installer. */
function genericOutcome(pkg: Package): Outcome {
  const tools = AGENT_TOOLS.join(", ");
  const args = JSON.stringify([pkg.mcp]);
  const steps = [
    `add this MCP stdio server to your harness's MCP config: name: load-lock, command: ${pkg.node}, args: ${args} (tools: ${tools})`,
    "make sure your harness instructions tell agents to use it (see docs/AGENT_GUIDE.md)",
  ];
  const text =
    `\nAdd this MCP stdio server to your harness's MCP config:\n\n` +
    `  name: load-lock\n  command: ${pkg.node}\n  args: ${args}\n\n` +
    `Tools: ${tools}.\n` +
    `Then make sure your harness instructions tell agents to use it (see docs/AGENT_GUIDE.md).\n`;
  return { report: { harness: GENERIC, action: "install", steps }, text, manual: [], complete: true };
}

export async function installCommand(opts: InstallOptions): Promise<Outcome> {
  const d = harnessOf("install", opts.harness, [GENERIC]);
  const pkg = runningPackage();
  if (!fs.existsSync(pkg.mcp)) {
    throw new Error(`compiled entry not found at ${pkg.mcp} — run \`npm run build\` inside the load-lock package first`);
  }
  if (!d) return genericOutcome(pkg);

  const c = ctxOf(opts);
  const given: PrepareOptions = {
    ...opts,
    copiesInUse: () => [...copiesRunBy(Object.values(DESCRIPTORS), c), ...findInstalledCopies(c.platform, c.env).map((copy) => copy.path)],
  };
  const instead = d.installInstead?.(c, pkg, given);
  const writes = instead ? [instead] : d.parts(c).map((p) => p.prepare(pkg, given));
  const manual: string[] = [];
  const steps = opts.check ? [] : writes.flatMap((write) => write(manual));
  if (!opts.check && !instead) steps.push(...(d.installNotes?.(c, pkg) ?? []));
  steps.push(...manual);
  return { report: { harness: d.id, action: "install", steps }, text: listed(`load-lock installed for ${opts.harness}`, steps), manual, complete: true };
}

export async function uninstallCommand(opts: UninstallOptions): Promise<Outcome> {
  const d = harnessOf("uninstall", opts.harness)!;
  const c = ctxOf(opts);
  const steps: string[] = [];
  const manual: string[] = [];
  const leftFiles = new Set<string>();
  for (const part of d.parts(c)) {
    try {
      steps.push(...part.remove(manual));
    } catch (e) {
      if (!(e instanceof ConfigFileError)) throw e;
      leftFiles.add(e.file);
      manual.push(`${e.message}. Fix it and run this again, or remove any load-lock entry from it by hand`);
    }
  }
  if (steps.length === 0 && manual.length === 0) steps.push("nothing to remove");
  const configs = configsOf(d, c);
  for (const i of integrationsOf(d, c)) {
    if (i.owner === "other" && configs.includes(i.file) && !leftFiles.has(i.file)) steps.push(`kept ${i.detail} in ${i.file}: not written by load-lock install, remove it by hand if you want to`);
  }
  steps.push(...(d.uninstallNotes?.(c) ?? []), ...manual);
  const complete = leftFiles.size === 0;
  const title = complete ? `load-lock uninstalled for ${opts.harness}` : `load-lock uninstall for ${opts.harness} is incomplete`;
  return { report: { harness: d.id, action: "uninstall", steps }, text: listed(title, steps), manual, complete };
}
