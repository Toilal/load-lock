/**
 * `load-lock setup` (issue #58): inventory of every load-lock integration on
 * this machine, across every harness `load-lock install` supports, plus the
 * runtime copies (#52 / copies.ts), and the plan (#59) that converges them.
 *
 * For each harness it lists what it finds — skill copies, MCP
 * registrations, loose hooks, plugins, policy sections, sandbox grants —
 * who wrote each entry (our installer, the harness's plugin system, ACE,
 * or something else), whether an entry points at a load-lock copy that no
 * longer exists, the current rung (plugin / loose / mcp / skill / none),
 * and duplicates. Where they are and how they are recognised is in the
 * harness descriptors (`src/cli/harnesses/`), shared with `install`.
 *
 * `inventory` and `planConverge` only READ; `applyPlan` writes.
 */
import path from "node:path";
import { findInstalledCopies, thisCopy, type InstalledCopy } from "./copies.js";
import { projectHookFiles, removeClaudeLoose, removeProjectHooks } from "./harnesses/claude-code.js";
import { CLAUDE_PLUGIN_NAME } from "./harnesses/entries.js";
import { DESCRIPTORS } from "./harnesses/index.js";
import { inPrunableCache } from "./harnesses/package.js";
import { integrationsOf, unreadableConfigs, type UnreadableConfig } from "./harnesses/scan.js";
import { HARNESSES, activePlugin, ctxOf, type Ctx, type CtxOptions, type Harness, type Integration, type IntegrationKind } from "./harnesses/types.js";
import { installCommand } from "./install.js";
import { checkReplaceable } from "./md-section.js";
import { loadRuntimes, readDaemonInfo, type RuntimeCopy } from "../shared/runtimes.js";
import { probeTransport, resolveStateDir, sandboxSocketPath } from "../shared/transport.js";
import { PKG_NAME } from "../shared/pkginfo.js";

/**
 * Rung on the ladder (#47): `plugin` = harness plugin active, `loose` =
 * `load-lock install` wiring (hooks / policy / grants), `mcp` = only an MCP
 * registration, `skill` = only the skill, `none` = nothing found.
 */
export type Rung = "plugin" | "loose" | "mcp" | "skill" | "none";

export interface HarnessInventory {
  harness: Harness;
  rung: Rung;
  integrations: Integration[];
  /** Config files `install` edits that it would refuse to rewrite. */
  unreadable: UnreadableConfig[];
  /** Duplicates, stale entries and other problems worth fixing. */
  findings: string[];
}

export interface Inventory {
  home: string;
  project: string;
  harnesses: HarnessInventory[];
  runtime: {
    /** Copies detectable on disk (copies.ts). */
    copies: InstalledCopy[];
    /** The copy the daemon last recorded in daemon.json (#52). */
    daemon: { path: string; version: string | null } | null;
    /** Copies the daemon has seen via the client handshake (#52). */
    known: RuntimeCopy[];
  };
  findings: string[];
}

// ------------------------------------------------------------ rung + findings

function rungOf(list: Integration[]): Rung {
  if (list.some(activePlugin)) return "plugin";
  if (list.some((i) => i.kind === "hooks" || i.kind === "policy" || i.kind === "grants")) return "loose";
  if (list.some((i) => i.kind === "mcp")) return "mcp";
  if (list.some((i) => i.kind === "skill")) return "skill";
  return "none";
}

function findingsOf(h: Harness, list: Integration[]): string[] {
  const f: string[] = [];
  const plugins = list.filter(activePlugin);
  const hooks = list.filter((i) => i.kind === "hooks");
  const mcps = list.filter((i) => i.kind === "mcp");
  const skills = list.filter((i) => i.kind === "skill");

  if (plugins.length && hooks.length) {
    f.push(`loose + plugin double install: hooks in ${[...new Set(hooks.map((i) => i.file))].join(", ")} run next to the plugin's`);
  }
  if (plugins.length > 1) f.push(`plugin registered ${plugins.length} times: ${plugins.map((i) => i.detail).join("; ")}`);
  // A Claude Code plugin bundles an MCP server; the OpenCode plugin brings its own tools.
  const toolSources = mcps.length + (plugins.length ? 1 : 0);
  if (toolSources > 1) {
    f.push(
      `MCP registered ${toolSources} times: ` +
        [...(plugins.length ? [h === "opencode" ? "plugin tools" : "plugin-bundled server"] : []), ...mcps.map((i) => `${i.detail} in ${i.file}`)].join("; "),
    );
  }
  const hookCopies = new Set(hooks.map((i) => i.copy ?? i.owner + i.file));
  if (hookCopies.size > 1) f.push(`hooks from ${hookCopies.size} different sources: ${hooks.map((i) => i.copy ?? i.file).join("; ")}`);
  for (const i of hooks) {
    const subs = i.detail.split(", ");
    if (new Set(subs).size !== subs.length) f.push(`duplicate hook entries in ${i.file}: ${i.detail}`);
  }
  if (skills.length > 1) f.push(`skill installed ${skills.length} times: ${skills.map((i) => i.file).join("; ")}`);
  for (const i of list) {
    if (i.stale) f.push(`stale ${i.kind} entry (${i.detail} in ${i.file}) points at a missing copy${i.copy ? ` ${i.copy}` : ""}`);
    if (i.legacy && i.owner === "installer" && !i.stale) f.push(`${i.detail} in ${i.file} is not loaded: re-run \`load-lock install --harness ${h}\` to replace it`);
    if (i.wide) f.push(`${i.file} grants the sandbox the whole state dir: re-run \`load-lock install --harness omac\` to grant the sandbox socket only`);
    if (i.ungranted) f.push(`${i.file} does not grant the sandbox the running copy of load-lock (${i.ungranted})`);
    if (i.kind === "plugin" && i.enabled === false) f.push(`plugin ${i.detail} is installed but disabled`);
    if (i.kind === "plugin" && i.owner === "ace") f.push(`ACE skills-dir plugin at ${i.file} (whether Claude Code loads it is unverified, see #63)`);
  }
  return f;
}

// ------------------------------------------------------------------ public

function scanHarness(h: Harness, c: Ctx): HarnessInventory {
  let integrations: Integration[];
  try {
    integrations = integrationsOf(DESCRIPTORS[h], c);
  } catch {
    integrations = []; // best-effort: a scanner never fails the inventory
  }
  const unreadable = unreadableConfigs(DESCRIPTORS[h], c);
  const findings = [...unreadable.map((u) => `${u.file} ${u.reason}: load-lock does not edit it`), ...findingsOf(h, integrations)];
  return { harness: h, rung: rungOf(integrations), integrations, unreadable, findings };
}

/** Inventory of one harness only (no runtime copies). */
export function inventoryHarness(h: Harness, opts: CtxOptions): HarnessInventory {
  return scanHarness(h, ctxOf(opts));
}

/**
 * Claude Code's mode (#62): `plugin` (the plugin is active), `loose`
 * (`load-lock install` wiring: MCP server, hooks or CLAUDE.md section),
 * `both`, or `none`. The skill doesn't count: the plugin ships none.
 */
export type ClaudeCodeMode = "plugin" | "loose" | "both" | "none";

export function claudeCodeMode(h: HarnessInventory): ClaudeCodeMode {
  const plugin = h.integrations.some(activePlugin);
  const loose = h.integrations.some((i) => i.owner === "installer" && (i.kind === "mcp" || i.kind === "hooks" || i.kind === "policy"));
  return plugin && loose ? "both" : plugin ? "plugin" : loose ? "loose" : "none";
}

export function inventory(opts: CtxOptions): Inventory {
  const c = ctxOf(opts);
  const harnesses = HARNESSES.map((h) => scanHarness(h, c));

  const stateDir = resolveStateDir(c.platform, c.env);
  const copies = findInstalledCopies(c.platform, c.env);
  const dinfo = readDaemonInfo(stateDir);
  const findings: string[] = [];
  const versions = new Set(copies.map((x) => x.version).filter((v): v is string => v !== null));
  if (versions.size > 1) {
    findings.push(`multiple load-lock versions installed (${[...versions].sort().join(", ")}); the daemon restarts by itself only onto its own updated copy or the PATH install`);
  }
  return {
    home: c.home,
    project: c.project,
    harnesses,
    runtime: {
      copies,
      daemon: dinfo?.packageRoot ? { path: dinfo.packageRoot, version: dinfo.version ?? null } : null,
      known: loadRuntimes(stateDir),
    },
    findings,
  };
}

const RUNG_LABEL: Record<Rung, string> = {
  plugin: "plugin",
  loose: "loose (`load-lock install`)",
  mcp: "MCP only",
  skill: "skill only",
  none: "not installed",
};

/** The hooks of a harness that load-lock is wired to. */
export interface HookWiring {
  harness: Harness;
  /** `plugin`: its plugin brings them; `unknown`: no entry was found, but a config cannot be read. */
  state: "plugin" | "wired" | "incomplete" | "none" | "unknown";
  /** Those `install` would add beside the entries there are. */
  missing: string[];
  /** The removed load-lock copies that entries still run. */
  gone: string[];
}

/** Undefined for a harness without load-lock, or whose hooks are not a thing load-lock writes. */
export function hookWiring(h: HarnessInventory): HookWiring | undefined {
  const { hooks } = DESCRIPTORS[h.harness];
  if (!hooks || h.rung === "none") return undefined;
  const entries = h.integrations.filter((i) => i.kind === "hooks");
  const gone = [...new Set(entries.filter((i) => i.stale).map((i) => i.copy ?? i.file))];
  if (h.rung === "plugin") return { harness: h.harness, state: "plugin", missing: [], gone };
  const missing = missingHooks(hooks, entries);
  const absent = h.unreadable.length ? "unknown" : "none";
  return { harness: h.harness, state: !entries.length ? absent : missing.length || gone.length ? "incomplete" : "wired", missing, gone };
}

function missingHooks(wanted: string[], entries: Integration[]): string[] {
  const wired = entries.flatMap((i) => i.detail.split(", "));
  return wanted.filter((name) => !wired.includes(name));
}

/** Human-readable inventory. */
export function formatInventory(inv: Inventory): string {
  const tilde = (p: string) => (p === inv.home || p.startsWith(inv.home + path.sep) ? "~" + p.slice(inv.home.length) : p);
  const lines: string[] = [`load-lock setup: inventory (read-only), project ${tilde(inv.project)}`, ""];
  const width = Math.max(...inv.harnesses.map((h) => h.harness.length));
  for (const h of inv.harnesses) {
    lines.push(`${h.harness.padEnd(width)}  ${RUNG_LABEL[h.rung]}`);
    for (const i of h.integrations) {
      const via = i.copy ? ` -> ${tilde(i.copy)}${i.stale ? " (missing)" : ""}` : "";
      const en = i.enabled === false ? " (disabled)" : "";
      lines.push(`  ${i.kind.padEnd(6)} ${i.scope.padEnd(7)} ${tilde(i.file)}: ${i.detail}${en} [${i.owner}]${via}`);
    }
    for (const f of h.findings) lines.push(`  ! ${f.split(inv.home).join("~")}`);
  }
  lines.push("", "runtime copies:");
  for (const x of inv.runtime.copies) lines.push(`  ${x.source.padEnd(14)} ${x.version ?? "?"}  ${tilde(x.path)}`);
  if (inv.runtime.daemon) lines.push(`  daemon runs    ${inv.runtime.daemon.version ?? "?"}  ${tilde(inv.runtime.daemon.path)}`);
  for (const k of inv.runtime.known) lines.push(`  seen by daemon ${k.version}  ${tilde(k.path)}`);
  for (const f of inv.findings) lines.push(`  ! ${f}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------- converge
//
// `load-lock setup --yes` (issue #59) converges each harness that already
// has some load-lock wiring to the recommended layout: the highest rung we
// can reach, exactly one of each. It only uses moves the installers can
// undo — `load-lock install` (merge-only) and removing entries in the exact
// shape `install` writes — so `install` / `uninstall` reverse it. Entries
// written by anyone else (the harness's plugin system, ACE, manual edits)
// are never touched: the plan prints what to do instead.

export interface PlanStep {
  harness: Harness;
  /**
   * `install`: run `load-lock install --harness <h>` (after removing the
   * installer-shaped hooks of project files it does not write to).
   * `remove-loose`: drop the
   * loose Claude Code wiring an active plugin replaces (MCP server, hooks,
   * CLAUDE.md section; the skill stays). `manual`: printed, never applied.
   */
  action: "install" | "remove-loose" | "manual";
  detail: string;
}

export interface Plan {
  steps: PlanStep[];
  /** One-time hints (upgrade path), not actions. */
  hints: string[];
}

export interface PlanOptions {
  /** Package root of the copy running setup; null when unknown. */
  selfCopy: string | null;
  /** True when that copy lives in a cache npm/opencode may prune. */
  selfEphemeral: boolean;
}

function installerOwned(list: Integration[], kind: IntegrationKind): Integration[] {
  return list.filter((i) => i.kind === kind && i.owner === "installer");
}

function needsRefresh(h: HarnessInventory): boolean {
  const L = h.integrations;
  // any working OpenCode plugin entry will do (e.g. a pinned one the user chose)
  if (h.harness === "opencode") {
    return !L.some(activePlugin) || L.some((i) => i.owner === "installer" && (i.legacy || i.stale));
  }
  const d = DESCRIPTORS[h.harness];
  if (d.provides.some((k) => installerOwned(L, k).length === 0)) return true;
  if (L.some((i) => i.owner === "installer" && (i.stale || i.wide || i.ungranted))) return true;
  const hooks = installerOwned(L, "hooks");
  if (new Set(hooks.map((i) => i.copy)).size > 1) return true;
  const wired = hooks.map((i) => i.detail.split(", "));
  if (wired.some((names) => new Set(names).size !== names.length)) return true;
  return missingHooks(d.hooks ?? [], hooks).length > 0;
}

/** Manual steps for entries we will not touch. */
function foreignSteps(h: HarnessInventory, keepForeignMcp: boolean, why: string): PlanStep[] {
  const steps: PlanStep[] = [];
  const L = h.integrations;
  const mcps = L.filter((i) => i.kind === "mcp" && i.owner !== "installer");
  // with a plugin or our own MCP entry in place, any other registration is a duplicate
  if (!keepForeignMcp) {
    for (const i of mcps) steps.push({ harness: h.harness, action: "manual", detail: `remove ${i.detail} from ${i.file} (${why})` });
  }
  for (const i of L.filter((x) => x.kind === "hooks" && x.owner !== "installer")) {
    steps.push({ harness: h.harness, action: "manual", detail: `remove the load-lock hooks (${i.detail}) from ${i.file} (${why})` });
  }
  const skills = L.filter((i) => i.kind === "skill");
  if (skills.length > 1) {
    steps.push({
      harness: h.harness,
      action: "manual",
      detail: `skill installed ${skills.length} times (${skills.map((i) => i.file).join("; ")}): keep one`,
    });
  }
  const plugins = L.filter(activePlugin);
  if (plugins.length > 1) {
    steps.push({
      harness: h.harness,
      action: "manual",
      detail:
        h.harness === "claude-code"
          ? `plugin enabled in ${plugins.length} places (${plugins.map((i) => i.file).join("; ")}): keep one with /plugin`
          : `plugin listed ${plugins.length} times (${plugins.map((i) => `${i.detail} in ${i.file}`).join("; ")}): keep one`,
    });
  }
  return steps;
}

/** The running copy, and whether it sits in the npx / opencode cache. */
export function selfCopy(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): PlanOptions {
  const self = thisCopy()?.path ?? null;
  return { selfCopy: self, selfEphemeral: self !== null && inPrunableCache(self, platform, env) };
}

export function planConverge(inv: Inventory, opts: PlanOptions): Plan {
  const steps: PlanStep[] = [];
  const hints: string[] = [];
  for (const h of inv.harnesses) {
    const L = h.integrations;
    const broken = h.unreadable.filter((u) => u.mentionsLoadLock && !u.usable);
    const refused = h.unreadable.length ? ` (refused until fixed: ${h.unreadable.map((u) => `${u.file} ${u.reason}`).join("; ")})` : "";
    if (broken.length && !(h.harness === "claude-code" && h.rung === "plugin")) {
      steps.push({
        harness: h.harness,
        action: "install",
        detail: `load-lock install --harness ${h.harness}${refused}`,
      });
      continue;
    }
    // an installer entry that does not work (e.g. an OpenCode path to a removed copy) still needs converging
    if (h.rung === "none" && !L.some((i) => i.owner === "installer" && (i.stale || i.legacy))) continue;

    // Claude Code with its plugin active: the plugin replaces the loose wiring.
    if (h.harness === "claude-code" && h.rung === "plugin") {
      const loose = L.filter((i) => i.owner === "installer" && (i.kind === "mcp" || i.kind === "hooks" || i.kind === "policy"));
      if (loose.length || broken.length) {
        const kinds = loose.length ? [...new Set(loose.map((i) => i.kind))].join(", ") : "wiring";
        steps.push({
          harness: h.harness,
          action: "remove-loose",
          detail:
            `remove the loose ${kinds} from \`load-lock install\` ` +
            "(the plugin provides them; the skill stays). Undo: load-lock install --harness claude-code --legacy" +
            (broken.length ? refused : ""),
        });
      }
      steps.push(...foreignSteps(h, false, "the plugin bundles its own MCP server and hooks"));
      for (const i of L.filter((x) => x.kind === "plugin" && x.enabled === false)) {
        steps.push({ harness: h.harness, action: "manual", detail: `${i.detail} in ${i.file} is disabled: enable it with /plugin, or remove it with /plugin uninstall` });
      }
      continue;
    }

    // Everything else converges onto the installer's wiring.
    const { mcpSlot: slot, projectScoped } = DESCRIPTORS[h.harness];
    const occupied = slot ? L.find((i) => i.kind === "mcp" && i.owner !== "installer" && i.detail === slot) : undefined;
    const aceSkill = h.harness === "claude-code" ? L.find((i) => i.kind === "skill" && i.owner === "ace" && i.scope === "user" && path.basename(i.file) === "load-lock") : undefined;
    const projectOnly = projectScoped && !L.some((i) => i.owner === "installer" && i.scope === "project");
    let installed = false;
    if (needsRefresh(h) && !projectOnly) {
      if (occupied) {
        steps.push({
          harness: h.harness,
          action: "manual",
          detail: `${occupied.detail} in ${occupied.file} was not written by \`load-lock install\`; keep it, or remove it and run \`load-lock install --harness ${h.harness}\``,
        });
      } else if (aceSkill) {
        steps.push({
          harness: h.harness,
          action: "manual",
          detail: `the skill at ${aceSkill.file} is managed by ACE (\`load-lock install --harness claude-code\` leaves it in place); run that yourself if you want the loose wiring`,
        });
      } else if (opts.selfEphemeral) {
        steps.push({
          harness: h.harness,
          action: "manual",
          detail:
            `this load-lock runs from a cache copy (${opts.selfCopy ?? "?"}) that npm may prune; install it globally ` +
            `(npm i -g ${PKG_NAME}) and re-run \`load-lock setup\` to wire ${h.harness}`,
        });
      } else {
        steps.push({ harness: h.harness, action: "install", detail: `load-lock install --harness ${h.harness}${refused}` });
        installed = true;
      }
    }
    const ownMcp = installed || installerOwned(L, "mcp").length > 0 || L.some(activePlugin);
    steps.push(...foreignSteps(h, !ownMcp, ownMcp ? "load-lock is already registered" : ""));
  }

  const cc = inv.harnesses.find((h) => h.harness === "claude-code");
  if (cc && cc.rung !== "none" && cc.rung !== "plugin") {
    hints.push(
      "Claude Code: the plugin adds the same wiring as one toggleable unit: " +
        `/plugin marketplace add aron98/load-lock, then /plugin install ${CLAUDE_PLUGIN_NAME}@load-lock; re-run load-lock setup afterwards`,
    );
  }
  const none = inv.harnesses.filter((h) => h.rung === "none" && !steps.some((s) => s.harness === h.harness)).map((h) => h.harness);
  if (none.length) hints.push(`not installed: ${none.join(", ")} (load-lock install --harness <name> adds one)`);
  return { steps, hints };
}

// ------------------------------------------------------------------- apply

export interface ApplyOptions {
  project: string;
}

export interface ApplyResult {
  done: string[];
  /** One message per harness whose step failed; the other harnesses are still converged. */
  failed: string[];
  /** What became of each step of the plan, in its order. */
  outcomes: ("applied" | "failed" | "manual")[];
}

/** Apply the non-manual steps in order. */
export async function applyPlan(inv: Inventory, plan: Plan, opts: ApplyOptions): Promise<ApplyResult> {
  const c = ctxOf(opts);
  const done: string[] = [];
  const failed: string[] = [];
  const outcomes: ApplyResult["outcomes"] = [];
  for (const step of plan.steps) {
    const h = inv.harnesses.find((x) => x.harness === step.harness)!;
    if (step.action === "manual") {
      outcomes.push("manual");
      continue;
    }
    try {
      if (step.action === "remove-loose") {
        const manual: string[] = [];
        done.push(...[...removeClaudeLoose(c, manual), ...manual].map((d) => `${h.harness}: ${d}`));
      } else {
        const install = { harness: h.harness, project: opts.project };
        // A refusal must come before the hooks of the project are removed.
        await installCommand({ ...install, check: true });
        const d = DESCRIPTORS[h.harness];
        for (const file of projectHookFiles(d, c)) checkReplaceable(file);
        done.push(...removeProjectHooks(d, c).map((a) => `${h.harness}: ${a}`));
        done.push(...(await installCommand(install)).manual.map((a) => `${h.harness}: ${a}`));
        done.push(`${h.harness}: ran load-lock install --harness ${h.harness}`);
        if (h.harness === "omac" && !(await probeTransport(sandboxSocketPath(resolveStateDir(process.platform, process.env))))) {
          done.push(
            "omac: no daemon serves the sandbox socket yet: run `load-lock service restart` on the host, " +
              "sandboxes cannot reach the daemon until then",
          );
        }
      }
      outcomes.push("applied");
    } catch (e) {
      outcomes.push("failed");
      failed.push(`${h.harness}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { done, failed, outcomes };
}

const MARK: Record<ApplyResult["outcomes"][number], string> = { applied: "applied", failed: "FAILED", manual: "left to you" };

/** Human-readable plan. */
export function formatPlan(plan: Plan, applied?: ApplyResult): string {
  const lines: string[] = [""];
  if (!plan.steps.length) lines.push("plan: nothing to change, every installed harness has the recommended layout");
  else {
    lines.push(applied ? "plan:" : "plan (dry run, re-run with --yes to apply):");
    const width = Math.max(...plan.steps.map((s) => s.harness.length));
    plan.steps.forEach((s, i) => {
      const outcome = applied ? `${MARK[applied.outcomes[i]].padEnd(11)} ` : "";
      lines.push(`  ${outcome}${s.harness.padEnd(width)}  ${s.action.padEnd(12)} ${s.detail}`);
    });
  }
  if (applied) {
    if (applied.done.length) lines.push("", "done:", ...applied.done.map((x) => "  - " + x));
    if (applied.failed.length) lines.push("", "failed:", ...applied.failed.map((x) => "  - " + x));
  }
  for (const h of plan.hints) lines.push("", "hint: " + h);
  return lines.join("\n");
}
