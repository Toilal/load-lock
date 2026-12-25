/**
 * Installed-copy detection (issue #34): on a given machine several copies
 * of load-lock commonly coexist — the globally-installed CLI on PATH, and
 * the private copy opencode maintains under its npm cache (when its
 * `plugins` entry is a package spec — `install --harness opencode --pin
 * version|none`, or one written by hand — opencode installs its own copy;
 * the bare name is refreshed on opencode's schedule), and copies npx
 * installs under its cache when skill / ACE / pinned MCP entries launch
 * `npx -y @aron98/load-lock@<pin>` (issue #57).
 *
 * All scanning is best-effort: missing paths, unreadable files, and
 * unexpected layouts yield skipped entries or null versions — never a throw.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { installOf, pathBinCandidates } from "../shared/installs.js";
import { realpathOr } from "../shared/paths.js";
import { enclosingPackage, npxCacheRoot, opencodeCacheDir, PKG_NAME } from "../shared/pkginfo.js";
import { ownPackage } from "../shared/version.js";

export interface InstalledCopy {
  /** Where this copy was found. */
  source: "cli" | "path" | "opencode-cache" | "npx-cache";
  /** Path of the copy's package root (its package.json's directory). */
  path: string;
  /** Version string, or null when the package.json could not be read. */
  version: string | null;
}

/** The copy of load-lock this process runs from (its own package root). */
export function thisCopy(): InstalledCopy | null {
  const own = ownPackage();
  return own && { source: "cli", ...own };
}

/**
 * All installed copies of load-lock detectable on this machine:
 *  - "cli": the copy this process runs from.
 *  - "path": any `load-lock` binary found on PATH (deduped by real path,
 *    so a symlink to the running copy is recognized and not double-listed
 *    — a copy is only listed under "path" when it differs from "cli").
 *  - "opencode-cache": copies under opencode's private plugin cache.
 *  - "npx-cache": copies under npx's cache (`<npm cache>/_npx/<hash>/...`).
 */
export function findInstalledCopies(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): InstalledCopy[] {
  const copies: InstalledCopy[] = [];
  const seen = new Set<string>();

  const add = (c: InstalledCopy | null) => {
    if (!c) return;
    const real = realpathOr(c.path);
    if (seen.has(real)) return;
    seen.add(real);
    copies.push(c);
  };

  add(thisCopy());

  /** Adds the copy whose root is `root`, if there is one. */
  const addRoot = (source: InstalledCopy["source"], root: string): boolean => {
    const found = enclosingPackage(root, 1);
    if (found) add({ source, ...found });
    return found !== null;
  };

  for (const binPath of pathBinCandidates(platform, env)) {
    const found = installOf(binPath, platform);
    if (found) add({ source: "path", ...found });
  }

  // --- opencode cache scan --------------------------------------------------
  // The cache dir is <XDG_CACHE_HOME or ~/.cache>/opencode on every platform
  // (issue #115; see opencodeCacheDir).
  // 2.x layout (verified live): <dir>/npm/@aron98/load-lock@latest/<ts>/
  // where "@aron98" and "load-lock@latest" are two nested directories (a
  // normal npm scoped layout); URL-escaped single-directory variants like
  // "@aron98%2Fload-lock@latest" also occur. Under each <ts>: either the
  // real package at node_modules/@aron98/load-lock, or a top-level
  // package.json (npm-install root).
  // 1.x layouts (from its source): <dir>/packages/<spec>/node_modules/... (1.19)
  // and <dir>/node_modules/... (1.0).
  const addCacheCopy = (root: string): boolean => addRoot("opencode-cache", root);
  try {
    const cacheDir = opencodeCacheDir(platform, env);
    if (cacheDir) {
      addCacheCopy(join(cacheDir, "node_modules", PKG_NAME));
      const pkgsDir = join(cacheDir, "packages");
      if (existsSync(pkgsDir)) {
        for (const spec of readdirSync(pkgsDir)) addCacheCopy(join(pkgsDir, spec, "node_modules", PKG_NAME));
      }
    }
  } catch {
    /* cache scan is best-effort */
  }
  try {
    const cacheDir = opencodeCacheDir(platform, env);
    if (cacheDir) {
      const npmDir = join(cacheDir, "npm");
      if (existsSync(npmDir)) {
        const scanTimestampDirs = (pkgBase: string): void => {
          let tsDirs: string[] = [];
          try {
            tsDirs = readdirSync(pkgBase).filter((d) => statSync(join(pkgBase, d)).isDirectory());
          } catch {
            return;
          }
          for (const ts of tsDirs) {
            const nested = join(pkgBase, ts, "node_modules", PKG_NAME);
            const topLevel = join(pkgBase, ts);
            if (!addCacheCopy(nested)) addCacheCopy(topLevel);
          }
        };
        let scopeDirs: string[] = [];
        try {
          scopeDirs = readdirSync(npmDir).filter((d) => statSync(join(npmDir, d)).isDirectory());
        } catch {
          scopeDirs = [];
        }
        for (const scopeDir of scopeDirs) {
          if (scopeDir.startsWith("@aron98%2Fload-lock")) {
            // URL-escaped single-directory form.
            scanTimestampDirs(join(npmDir, scopeDir));
          } else if (scopeDir === "@aron98") {
            // Scoped layout: @aron98/<name>@<version-range>/<ts>/...
            let inner: string[] = [];
            try {
              inner = readdirSync(join(npmDir, scopeDir)).filter((d) => statSync(join(npmDir, scopeDir, d)).isDirectory());
            } catch {
              continue;
            }
            for (const nameDir of inner) {
              if (nameDir.startsWith("load-lock")) scanTimestampDirs(join(npmDir, scopeDir, nameDir));
            }
          }
        }
      }
    }
  } catch {
    /* cache scan is best-effort */
  }

  // --- npx cache scan -------------------------------------------------------
  // Layout: <npm cache>/_npx/<hash>/node_modules/@aron98/load-lock, one
  // <hash> dir per distinct npx package spec (e.g. per pinned version).
  try {
    const npxRoot = npxCacheRoot(platform, env);
    if (npxRoot && existsSync(npxRoot)) {
      for (const hash of readdirSync(npxRoot)) addRoot("npx-cache", join(npxRoot, hash, "node_modules", PKG_NAME));
    }
  } catch {
    /* npx cache scan is best-effort */
  }

  return copies;
}
