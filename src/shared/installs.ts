/**
 * Shared install-location helpers (issue #39): resolving the PATH-installed
 * copy of the CLI, detecting version drift between the running copy and that
 * install, and finding a usable daemon entry when the running copy's own
 * entry has vanished (e.g. a harness pruned an old plugin-cache copy while a
 * session still executes it from memory).
 *
 * This module adds the PATH-install scan to `./pkginfo.js`, and two probes on
 * top of it: `detectInstallDrift` (running copy OLDER than the PATH CLI, the
 * mirror image of `detectCliDrift` in `./drift.js`) and `resolveDaemonEntry`
 * (spawn fallback when this copy's own entry has vanished).
 *
 * Everything here is best-effort and never throws: missing paths, unreadable
 * files, and unexpected layouts yield null / false / the input unchanged.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, posix as posixPath, win32 as winPath } from "node:path";
import { realpathOr } from "./paths.js";
import { isWindows } from "./transport.js";
import { compareVersions, packageVersion } from "./version.js";
import { enclosingPackage, PKG_NAME, type PkgRootInfo } from "./pkginfo.js";

/** All `load-lock` binaries found on PATH, in PATH order (files only). */
export function pathBinCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const binNames = isWindows(platform) ? ["load-lock.cmd", "load-lock.exe", "load-lock"] : ["load-lock"];
  const sep = isWindows(platform) ? ";" : ":";
  const out: string[] = [];
  for (const dir of (env.PATH ?? "").split(sep).filter(Boolean)) {
    for (const bin of binNames) {
      try {
        const binPath = join(dir, bin);
        if (statSync(binPath).isFile()) out.push(binPath);
      } catch {
        /* unreadable PATH entry — skip */
      }
    }
  }
  return out;
}

/**
 * The FIRST PATH-resolved `load-lock`'s enclosing install. Symlinks are
 * resolved (npm/bun global layouts symlink the bin into the install), and a
 * plain shim script falls back to the PATH directory itself.
 */
export function pathInstall(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): PkgRootInfo | null {
  for (const binPath of pathBinCandidates(platform, env)) {
    const found = installOf(binPath, platform);
    if (found) return found;
  }
  return null;
}

/**
 * The copy a PATH binary runs, or null: the package its links lead to, else,
 * for a shim or wrapper script, the one around its directory, or on Windows
 * the one npm puts in the node_modules beside its shim.
 */
export function installOf(binPath: string, platform: NodeJS.Platform = process.platform): PkgRootInfo | null {
  const dir = dirname(binPath);
  return (
    enclosingPackage(dirname(realpathOr(binPath))) ??
    enclosingPackage(dir) ??
    (isWindows(platform) ? enclosingPackage(join(dir, "node_modules", PKG_NAME), 1) : null)
  );
}

/**
 * The host-wide installs on PATH, in PATH order: those a restart may go onto.
 * Entries that depend on where a process was launched are left out: relative
 * ones, and `node_modules/.bin` directories (a project's, or npx's cache).
 */
export function hostInstalls(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): PkgRootInfo[] {
  const { isAbsolute } = isWindows(platform) ? winPath : posixPath;
  const out: PkgRootInfo[] = [];
  for (const binPath of pathBinCandidates(platform, env)) {
    if (!isAbsolute(binPath) || inLocalBinDir(binPath)) continue;
    const found = installOf(binPath, platform);
    if (found) out.push(found);
  }
  return out;
}

/** Is a PATH binary in a `node_modules/.bin`, links resolved? One whose directory cannot be resolved counts as in one. */
export function inLocalBinDir(binPath: string): boolean {
  const isLocal = (dir: string) => basename(dir) === ".bin" && basename(dirname(dir)) === "node_modules";
  const dir = dirname(binPath);
  try {
    return isLocal(dir) || isLocal(realpathSync(dir));
  } catch {
    return true;
  }
}

export interface InstallDrift {
  /** Version of THIS running copy (src/shared/version.ts, cached). */
  ownVersion: string;
  /** Version of the PATH-resolved CLI install, or null when unresolvable. */
  pathVersion: string | null;
  /** True when the PATH install is strictly newer than this running copy. */
  stale: boolean;
}

/**
 * In-memory staleness probe (issue #39): a harness that loads plugin code
 * once at startup (opencode never hot-reloads plugins) keeps executing the
 * old copy after `npm i -g @aron98/load-lock@latest` — this detects exactly
 * that: the running copy vs. what the PATH `load-lock` resolves to.
 */
export function detectInstallDrift(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): InstallDrift {
  const ownVersion = packageVersion();
  const inst = pathInstall(platform, env);
  const pathVersion = inst?.version ?? null;
  return {
    ownVersion,
    pathVersion,
    stale: pathVersion != null && compareVersions(pathVersion, ownVersion) > 0,
  };
}

/**
 * Daemon entry to auto-spawn (issue #39, hypothesis 2): normally the running
 * copy's own dist/core/daemon-main.js. When that file has vanished — a
 * harness may prune its old plugin-cache timestamped dir while a session
 * still runs that copy in memory — spawn from the PATH-installed CLI's copy
 * instead, which is what the user most recently installed. If nothing on
 * PATH resolves either, the own path is returned unchanged so the spawn
 * fails with the original error rather than a misleading one.
 */
export function resolveDaemonEntry(ownEntry: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (existsSync(ownEntry)) return ownEntry;
  const inst = pathInstall(platform, env);
  if (inst) {
    const candidate = join(inst.path, "dist", "core", "daemon-main.js");
    if (existsSync(candidate)) return candidate;
  }
  return ownEntry;
}
