/**
 * `load-lock update` (issue #38): check the npm registry for a newer
 * version (npm is the only distribution channel), classify where THIS copy
 * lives before touching anything, and apply the update via the detected
 * package manager — or refuse honestly (repo checkouts, opencode-managed
 * cache copies, npx cache copies, unknown locations) rather than guessing. After a
 * successful apply, `service restart` moves the daemon onto the new code
 * immediately; the v1.3.0 version handshake stays as the safety net for
 * daemons nobody explicitly restarts.
 *
 * Classification and planning are pure functions of their arguments
 * (planted-layout testable, like shared/transport.ts); the registry and
 * package-manager spawns resolve `npm` through PATH, or beside node on
 * Windows, so tests stub them with a fake `npm` there — the real registry
 * is never contacted in tests and nothing is ever installed by them.
 *
 * Exit codes: 0 up-to-date / applied; 1 update available (`--check`,
 * including "an update exists but this copy cannot self-apply" refusals);
 * 70 failure (npm not found, registry unreachable, package manager failed,
 * refused in apply mode, or restart failed after an applied update).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { compareVersions, packageVersion } from "../shared/version.js";
import { gitRoot, realpathOr, within } from "../shared/paths.js";
import { npxCacheRoot, opencodeCacheRoot, PKG_NAME } from "../shared/pkginfo.js";
import { userHome } from "../shared/transport.js";
import { thisCopy } from "./copies.js";
import { serviceRestart, ServiceError } from "./service.js";

// ------------------------------------------------------- pure classification

export type SelfLocationKind = "bun-global" | "npm-global" | "opencode-cache" | "npx-cache" | "repo-checkout" | "unknown";

export interface SelfLocation {
  kind: SelfLocationKind;
  /** Package root of this copy. */
  path: string;
  /** Explanation shown in reports (part of the refusal reason when refusing). */
  detail: string;
}

/** Inputs classifySelf needs; callers resolve them (tests plant values). */
export interface ClassifyCtx {
  home: string;
  /** bun global node_modules root; default <home>/.bun/install/global/node_modules. */
  bunGlobalRoot?: string;
  /** `npm root -g` result; null when npm could not answer. */
  npmGlobalRoot: string | null;
  /** opencode cache root (XDG_CACHE_HOME, else ~/.cache: opencodeCacheRoot); null when unknown. */
  cacheRoot: string | null;
  /** npx cache root (<npm cache>/_npx); null/absent when unknown. */
  npxRoot?: string | null;
}

/**
 * Containment that survives symlinks on either side (issue #108): the copy's
 * root comes realpath'd from thisCopy(), while `npm root -g`, the npx/opencode
 * cache roots and $HOME are reported as configured — on macOS e.g. under
 * /var -> /private/var, or a symlinked prefix/HOME — so compare every
 * combination of the raw and resolved paths.
 */
function isUnder(dir: string, root: string): boolean {
  const dirs = [dir, realpathOr(dir)];
  const roots = [root, realpathOr(root)];
  return dirs.some((d) => roots.some((r) => within(d, r)));
}

/**
 * Classify where this copy of load-lock lives, BEFORE touching anything:
 *  - bun global (<home>/.bun/install/global/node_modules/...) → update via bun
 *  - npm global (under `npm root -g`) → update via npm
 *  - opencode cache copy (<cache>/opencode/..., any 1.x/2.x layout) → refuse: opencode
 *    manages this copy and refreshes it on its own schedule
 *  - npx cache copy (<npm cache>/_npx/...) → refuse: whatever launches it
 *    via `npx @aron98/load-lock@<pin>` (skill / ACE / MCP entry) owns the pin
 *  - repo checkout (nearest .git found by walking up, like the omac
 *    read-grant logic) → refuse with a pointer to the git workflow
 *  - anything else → unknown → refuse honestly rather than guessing
 */
export function classifySelf(pkgRoot: string, ctx: ClassifyCtx): SelfLocation {
  const bunRoot = ctx.bunGlobalRoot ?? join(ctx.home, ".bun", "install", "global", "node_modules");
  if (isUnder(pkgRoot, bunRoot)) {
    return { kind: "bun-global", path: pkgRoot, detail: `bun global install under ${bunRoot}` };
  }
  if (ctx.npmGlobalRoot && isUnder(pkgRoot, ctx.npmGlobalRoot)) {
    return { kind: "npm-global", path: pkgRoot, detail: `npm global install under ${ctx.npmGlobalRoot}` };
  }
  if (ctx.cacheRoot && isUnder(pkgRoot, join(ctx.cacheRoot, "opencode"))) {
    return { kind: "opencode-cache", path: pkgRoot, detail: `opencode-managed cache copy under ${join(ctx.cacheRoot, "opencode")}` };
  }
  if (ctx.npxRoot && isUnder(pkgRoot, ctx.npxRoot)) {
    return { kind: "npx-cache", path: pkgRoot, detail: `npx cache copy under ${ctx.npxRoot}` };
  }
  const checkout = gitRoot(pkgRoot);
  if (checkout) return { kind: "repo-checkout", path: pkgRoot, detail: `git checkout (.git at ${checkout})` };
  return { kind: "unknown", path: pkgRoot, detail: "not a recognized bun/npm global, opencode/npx cache, or git checkout location" };
}

export type UpdatePlan =
  | { action: "install"; argv: string[]; detail: string }
  | { action: "refuse"; reason: string; /** What to do instead, also said in `reason`. */ remedy: string };

function refuse(why: string, remedy: string): UpdatePlan {
  return { action: "refuse", reason: `${why} — ${remedy}`, remedy };
}

/** What to run for the detected location — or why we refuse to guess. */
export function planUpdate(loc: SelfLocation): UpdatePlan {
  switch (loc.kind) {
    case "bun-global":
      return { action: "install", argv: ["bun", "i", "-g", `${PKG_NAME}@latest`], detail: loc.detail };
    case "npm-global":
      return { action: "install", argv: ["npm", "i", "-g", `${PKG_NAME}@latest`], detail: loc.detail };
    case "opencode-cache":
      return refuse(
        `this copy lives in opencode's npm cache (${loc.path}); opencode manages it and refreshes it on its own schedule`,
        `update the PATH-installed CLI instead (npm i -g ${PKG_NAME}@latest)`,
      );
    case "npx-cache":
      return refuse(
        `this copy lives in the npx cache (${loc.path}); it is whatever version the launching npx command pins`,
        `bump the pinned version (the \`npx -y ${PKG_NAME}@<version>\` in your MCP/skill config, or the ACE artifact) ` +
          `to move it, and update the PATH-installed CLI separately (npm i -g ${PKG_NAME}@latest)`,
      );
    case "repo-checkout":
      return refuse(`this copy is a git checkout (${loc.path})`, "update it via your git workflow (e.g. git pull), not a package manager");
    case "unknown":
      return refuse(
        `cannot tell how this copy (${loc.path}) was installed, refusing to guess`,
        `if it is a global install, run npm i -g ${PKG_NAME}@latest (or the bun equivalent) by hand`,
      );
  }
}

// ------------------------------------------------------------ CLI wiring

export interface UpdateOptions {
  /** --check: report only, never install or restart. */
  check: boolean;
  /** --json: machine-readable output (house style: humans get prose). */
  json: boolean;
}

/** The system and the node of this process; tests give others. */
export interface Host {
  platform: NodeJS.Platform;
  execPath: string;
}

/**
 * How to start npm without a shell, or null when it is not found. On Windows
 * npm is a `.cmd` script, which Node does not start: its `npm-cli.js` is run
 * with this node, looked for where the launcher of the Claude Code plugin
 * (`npxCommand`) looks for `npx-cli.js`.
 */
export function npmCommand({ platform, execPath }: Host): string[] | null {
  if (platform !== "win32") return ["npm"];
  const dir = join(execPath, "..");
  const cli = [join(dir, "node_modules"), join(dir, "..", "lib", "node_modules")]
    .map((modules) => join(modules, "npm", "bin", "npm-cli.js"))
    .find((file) => existsSync(file));
  return cli ? [execPath, cli] : null;
}

/** npm did not start, so the registry was not asked. */
class NpmNotStarted extends Error {
  constructor(cause?: NodeJS.ErrnoException) {
    super(!cause || cause.code === "ENOENT" ? "npm was not found" : `npm could not be started (${cause.message})`);
  }
}

/** One npm invocation, bounded; resolves null on timeout, rejects with NpmNotStarted. */
function npmOutput(npm: string[] | null, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string } | null> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    if (!npm) {
      reject(new NpmNotStarted());
      return;
    }
    let child;
    try {
      child = spawn(npm[0], [...npm.slice(1), ...args], { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      reject(new NpmNotStarted(e as Error));
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding("utf8").on("data", (b) => (stdout += b));
    child.stderr?.setEncoding("utf8").on("data", (b) => (stderr += b));
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(new NpmNotStarted(e));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Latest published version from the npm registry, or null on failure; throws NpmNotStarted. */
async function viewLatest(npm: string[] | null, timeoutMs: number): Promise<string | null> {
  const r = await npmOutput(npm, ["view", PKG_NAME, "version"], timeoutMs);
  if (!r || r.code !== 0) return null;
  // `npm view <pkg> version` prints the bare version (possibly quoted).
  const line = r.stdout.trim().split("\n").pop() ?? "";
  const v = line.replace(/^"|"$/g, "").trim();
  return /^\d+(\.\d+)*(-.*)?$/.test(v) ? v : null;
}

/** `npm root -g` (the global node_modules dir), or null on failure. */
async function npmGlobalRoot(npm: string[] | null, timeoutMs: number): Promise<string | null> {
  const r = await npmOutput(npm, ["root", "-g"], timeoutMs).catch(() => null);
  if (!r || r.code !== 0) return null;
  const line = r.stdout.trim().split("\n").pop() ?? "";
  return line || null;
}

function fail(msg: string): never {
  process.stderr.write(`load-lock: ${msg}\n`);
  process.exit(70);
}

/** Where the copies of each kind live on this machine, but for the root that npm gives. */
export function copyRoots(platform = process.platform, env = process.env): Omit<ClassifyCtx, "npmGlobalRoot"> {
  return {
    home: userHome(),
    cacheRoot: opencodeCacheRoot(platform, env),
    npxRoot: npxCacheRoot(platform, env),
  };
}

/**
 * The `load-lock update` command. Prints a structured report (JSON with
 * --json, prose otherwise) and returns the exit code:
 *   0  up-to-date (check) or applied successfully
 *   1  update available (--check; includes "cannot self-apply" refusals)
 *   70 failure or refusal in apply mode
 */
export async function updateCommand(
  opts: UpdateOptions,
  host: Host = { platform: process.platform, execPath: process.execPath },
): Promise<number> {
  const timeoutMs = 30_000;
  const out = (v: unknown, human: () => string): void => {
    if (opts.json) process.stdout.write(JSON.stringify(v, null, 2) + "\n");
    else process.stdout.write(human() + "\n");
  };
  const locationReport = (loc: SelfLocation) => ({ kind: loc.kind, path: loc.path });

  // 1. Classify self BEFORE touching anything (local only, no registry).
  const self = thisCopy();
  const own = packageVersion();
  if (!self) {
    fail(`cannot resolve this copy's package root — run \`load-lock doctor\``);
  }
  const npm = npmCommand(host);
  const root = await npmGlobalRoot(npm, timeoutMs);
  const loc = classifySelf(self.path, {
    ...copyRoots(),
    npmGlobalRoot: root,
  });

  // 2. Check the registry (npm is the only distribution channel).
  const latest = await viewLatest(npm, timeoutMs).catch((e) => {
    if (!(e instanceof NpmNotStarted)) throw e;
    const plan = planUpdate(loc);
    const byHand = plan.action === "install" ? `run ${plan.argv.join(" ")} by hand` : plan.remedy;
    fail(`${e.message}, so the latest version of ${PKG_NAME} cannot be looked up — ${byHand}`);
  });
  if (latest === null) {
    fail(
      `could not determine the latest published version of ${PKG_NAME} (npm view failed — is the registry reachable?)`,
    );
  }

  // 3. Up to date (or this copy is ahead of the registry — nothing to do).
  if (compareVersions(latest, own) <= 0) {
    const ahead = compareVersions(latest, own) < 0;
    const report = {
      state: "up-to-date" as const,
      current_version: own,
      latest_version: latest,
      location: locationReport(loc),
      ...(ahead ? { note: `this copy (v${own}) is newer than the registry latest (v${latest}) — nothing to do` } : {}),
    };
    out(report, () =>
      `load-lock: up to date (v${own}; registry latest v${latest}; location: ${loc.kind})` +
      (ahead ? ` — this copy is ahead of the registry` : ""),
    );
    return 0;
  }

  // 4. An update exists: plan the apply for the classified location.
  const plan = planUpdate(loc);
  if (plan.action === "refuse") {
    const report = {
      state: "refused" as const,
      current_version: own,
      latest_version: latest,
      location: locationReport(loc),
      reason: plan.reason,
      next_action: plan.remedy,
    };
    if (opts.json || opts.check) out(report, () => `load-lock: update to v${latest} available, but refused: ${plan.reason}`);
    if (opts.check) return 1; // an update exists — this copy just cannot self-apply it
    process.stderr.write(`load-lock: v${latest} is available, but update refused: ${plan.reason}\n`);
    return 70;
  }

  // 5. --check: report what WOULD happen; touch nothing.
  if (opts.check) {
    const report = {
      state: "update-available" as const,
      current_version: own,
      latest_version: latest,
      location: locationReport(loc),
      command: plan.argv,
      next_action: "run `load-lock update` to apply it; the service restarts automatically afterwards",
    };
    out(
      report,
      () =>
        `load-lock: update available: v${own} -> v${latest} (location: ${loc.kind}; would run: ${plan.argv.join(" ")})`,
    );
    return 1;
  }

  // 6. Apply: run the detected package manager (output shown live;
  // with --json on stderr, stdout being for the report alone).
  const [manager, ...args] = plan.argv;
  const [command, ...leading] = manager === "npm" && npm ? npm : [manager];
  const progress = opts.json ? process.stderr : process.stdout;
  progress.write(`load-lock: updating v${own} -> v${latest} via ${plan.argv.join(" ")}\n`);
  const code = await new Promise<number | null>((resolve) => {
    let child;
    try {
      child = spawn(command, [...leading, ...args], { stdio: ["inherit", opts.json ? 2 : "inherit", "inherit"] });
    } catch (e) {
      fail(`cannot run ${plan.argv[0]}: ${(e as Error).message}`);
    }
    child.once("error", (e) => fail(`cannot run ${plan.argv[0]}: ${e.message}`));
    child.once("exit", (c) => resolve(c));
  });
  if (code !== 0) {
    fail(`update not applied: ${plan.argv.join(" ")} exited with code ${code} — the daemon keeps running the current code`);
  }

  // 7. Restart the service so the daemon moves onto the new code now
  // (the version handshake remains the safety net, not the primary means).
  try {
    const r = await serviceRestart();
    const report = {
      state: "updated" as const,
      from: own,
      to: latest,
      location: locationReport(loc),
      command: plan.argv,
      restarted: true,
      restart: { stop: r.stop, start: r.start },
    };
    out(report, () => `load-lock: updated v${own} -> v${latest}; ${r.stop}; ${r.start}`);
    return 0;
  } catch (e) {
    const reason = e instanceof ServiceError ? e.message : String((e as Error)?.message ?? e);
    const report = {
      state: "updated" as const,
      from: own,
      to: latest,
      location: locationReport(loc),
      command: plan.argv,
      restarted: false,
      restart_error: reason,
      next_action:
        "the update IS applied; the daemon still runs old code — the version handshake restarts it on the " +
        "next client contact if its own copy or the PATH install is the updated one, or run `load-lock service restart` manually (see docs/OPERATIONS.md)",
    };
    if (opts.json) out(report, () => "");
    process.stderr.write(`load-lock: updated v${own} -> v${latest}, but the service restart failed: ${reason}; ${report.next_action}\n`);
    return 70;
  }
}
