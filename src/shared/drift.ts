/**
 * Adapter-init drift notice (issue #38): when a harness adapter copy NEWER
 * than the PATH-installed `load-lock` CLI initializes — typically because
 * opencode refreshed its private cache copy — surface ONE clear notice
 * naming the exact command (`load-lock update`).
 *
 * Notify-first, NEVER auto-install: spawning a package manager from inside
 * a harness plugin needs explicit opt-in; the default is to tell the
 * agent/user, who can run `load-lock update` as an ordinary command or
 * tool call.
 *
 * Honest limitation (documented in docs/OPERATIONS.md): a harness session
 * that was already running keeps the OLD adapter code in memory until the
 * harness restarts — this notice is emitted by the NEW copy at its init,
 * which is the best it can do for sessions started before the refresh.
 *
 * npx-vs-PATH skew (issue #57): an MCP server launched via a pinned
 * `npx -y @aron98/load-lock@<pin>` runs from the npx cache; when that copy
 * is newer than the PATH CLI the notice names it as the npx copy.
 *
 * Pure and synchronous (PATH scan + package.json reads only) so both the
 * OpenCode plugin setup and the MCP server startup can call it inline.
 */
import { inLocalBinDir, installOf, pathBinCandidates } from "./installs.js";
import { isUnder } from "./paths.js";
import { npxCacheRoot, PKG_NAME } from "./pkginfo.js";
import { compareVersions, ownPackage } from "./version.js";

export interface CliDrift {
  /** Version of this (adapter) copy — the newer one. */
  ownVersion: string;
  /** Version of the PATH-resolved `load-lock` CLI copy — the older one. */
  cliVersion: string;
  /** Package root of the PATH-resolved CLI copy. */
  cliPath: string;
  /** Where this (adapter) copy lives: the npx cache, or anywhere else. */
  ownSource: "npx-cache" | "adapter";
  /** The one clear notice, with the exact command. */
  message: string;
}

/** The notice text (exported for tests and doc-sync checks). */
export function driftMessage(ownVersion: string, cliVersion: string, ownSource: CliDrift["ownSource"] = "adapter"): string {
  const own = ownSource === "npx-cache" ? "npx-cache copy (launched via npx)" : "adapter copy";
  return (
    `load-lock: this load-lock ${own} (v${ownVersion}) is newer than the installed CLI (v${cliVersion}). ` +
    `Run \`load-lock update\` to update the CLI on PATH and restart the daemon. ` +
    `(Notify only — nothing is auto-installed; if your CLI predates the \`update\` command, run ` +
    `\`npm i -g ${PKG_NAME}@latest\` instead.)`
  );
}

/**
 * Compare `ownVersion` (this adapter copy) with the version of the
 * `load-lock` binary that PATH resolves to, by reading that copy's
 * package.json — never by spawning the old CLI, which may predate any
 * introspection. Returns a drift notice when the PATH CLI is strictly
 * older; null when it is the same or newer, absent, or unreadable.
 * Best-effort: never throws.
 */
export function detectCliDrift(
  ownVersion: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  ownPath: string | null = ownPackage()?.path ?? null,
): CliDrift | null {
  try {
    const npxRoot = npxCacheRoot(platform, env);
    const ownSource: CliDrift["ownSource"] = ownPath && npxRoot && isUnder(ownPath, npxRoot) ? "npx-cache" : "adapter";
    // The first PATH hit is the CLI, whether or not its copy can be told; npx and npm put their own node_modules/.bin before it.
    const binPath = pathBinCandidates(platform, env).find((bin) => !inLocalBinDir(bin));
    const found = binPath === undefined ? null : installOf(binPath, platform);
    if (!found || found.version === null || compareVersions(found.version, ownVersion) >= 0) return null;
    return {
      ownVersion,
      cliVersion: found.version,
      cliPath: found.path,
      ownSource,
      message: driftMessage(ownVersion, found.version, ownSource),
    };
  } catch {
    return null;
  }
}
