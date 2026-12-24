/** The load-lock copy an installer wires a harness to, and the commands that run it. */
import fs from "node:fs";
import path from "node:path";
import { npxCacheRoot, opencodeCacheDir } from "../../shared/pkginfo.js";

export interface Package {
  root: string;
  cli: string;
  mcp: string;
  skill: string;
  node: string;
}

/** `binDir`: the `dist/` directory of the copy. */
export function packageOf(binDir?: string): Package {
  const root = path.resolve(binDir ?? path.join(import.meta.dirname ?? ".", "..", ".."), "..");
  return {
    root,
    cli: path.join(root, "dist", "cli", "main.js"),
    mcp: path.join(root, "dist", "mcp", "main.js"),
    skill: path.join(root, "skills", "load-lock", "SKILL.md"),
    node: stableNodePath(),
  };
}

/**
 * The node binary written into hooks and MCP entries. `process.execPath` is
 * the resolved binary, which under Homebrew is a versioned Cellar path
 * (`/opt/homebrew/Cellar/node/26.7.0/bin/node`) that `brew upgrade node`
 * deletes, breaking every installed hook. Prefer a symlink on PATH (or in a
 * well-known bin dir) that resolves to the same binary today and follows
 * upgrades; otherwise keep execPath (nvm's versioned dirs, Windows).
 */
export function stableNodePath(execPath = process.execPath, envPath = process.env.PATH ?? ""): string {
  if (process.platform === "win32") return execPath;
  let target: string;
  try {
    target = fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
  const dirs = [...envPath.split(path.delimiter), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "node");
    try {
      if (fs.lstatSync(candidate).isSymbolicLink() && fs.realpathSync(candidate) === target) return candidate;
    } catch {
      /* not there */
    }
  }
  return execPath;
}

/** One word of a hook command: harnesses run them through a shell. */
export function shellQuote(word: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `"${word}"` : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The command that runs `load-lock hook <harness> <sub>` from this copy;
 * `hookCommand` recognises it. On Windows the shell depends on the machine:
 * PowerShell takes a quoted first word for a string, not a program, and Git
 * Bash drops the backslashes of a bare one. So the node path is bare, with
 * forward slashes, unless it holds a character that a shell would read.
 */
export function hookLine(pkg: Package, harness: string, sub: string, platform: NodeJS.Platform = process.platform): string {
  const bare = platform === "win32" && /^[\p{L}\p{M}\p{N}_:\\/.+~@#-]+$/u.test(pkg.node);
  const node = bare ? pkg.node.replaceAll("\\", "/") : shellQuote(pkg.node, platform);
  return `${node} ${shellQuote(pkg.cli, platform)} hook ${harness} ${sub}`;
}

/** Is `dir` inside `root` (or `root` itself)? */
export function within(dir: string, root: string): boolean {
  const rel = path.relative(root, dir);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/**
 * Is this copy in a cache that npx or opencode may prune or replace? A path
 * entry to such a copy would break when the cache is cleaned.
 */
export function inPrunableCache(root: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  const caches = [npxCacheRoot(platform, env), opencodeCacheDir(platform, env)].filter((c): c is string => !!c);
  let real = root;
  try {
    real = fs.realpathSync(root);
  } catch {
    /* keep the given path */
  }
  return caches.some((c) => within(root, c) || within(real, c));
}
