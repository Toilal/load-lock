import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

/** Is `path` inside `root`, or `root` itself? Compares the paths as given: links are not resolved. */
export function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel.split(sep)[0] !== ".." && !isAbsolute(rel);
}

/** `path` with its links resolved, or as given when it does not exist. */
export function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The nearest directory from `dir` up that holds a `.git`, or null. */
export function gitRoot(dir: string): string | null {
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
