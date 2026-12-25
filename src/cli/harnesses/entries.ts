/**
 * Which entries of a harness config are load-lock's, and who wrote them.
 * `install`, `uninstall` and `setup` all decide it here. Best-effort reads: a
 * file that cannot be used holds no entry.
 */
import fs from "node:fs";
import path from "node:path";
import { PKG_NAME } from "../../shared/pkginfo.js";
import { isJsonObject } from "../../shared/validate.js";
import type { Integration, Owner } from "./types.js";

export function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

export function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export const isObject: (v: unknown) => v is Record<string, any> = isJsonObject;

/** Do two paths name one file or directory, links resolved? */
export function sameFile(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

/** All string leaves of a value (command / args / cmd, nested or flat). */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (isObject(v)) for (const x of Object.values(v)) strings(x, out);
  return out;
}

/** Package root of a `<root>/dist/<sub>/main.js` path, or null. */
export function copyOfEntry(p: string, sub: "mcp" | "cli"): string | null {
  if (!p.replace(/\\/g, "/").endsWith(`/dist/${sub}/main.js`)) return null;
  return path.resolve(p, "..", "..", "..");
}

/** Does another package live in this directory? One that is gone, or has no name, may have been load-lock. */
function isOtherPackage(root: string): boolean {
  const name = readJson(path.join(root, "package.json"))?.name;
  return typeof name === "string" && name !== PKG_NAME;
}

/** Is this directory a load-lock package, wherever it was unpacked? */
export const isPackageDir = (dir: string): boolean => path.isAbsolute(dir) && readJson(path.join(dir, "package.json"))?.name === PKG_NAME;

export interface EntryOwner {
  owner: Owner;
  copy?: string;
  stale?: boolean;
}

/**
 * Classify an MCP server entry. Returns null when it is not load-lock.
 * The installer's shape is `{ command: <node>, args: ["<root>/dist/mcp/main.js"] }`,
 * both absolute, under the key `load-lock`; `<root>` is not another package.
 */
export function mcpEntry(name: string, entry: unknown): EntryOwner | null {
  const strs = strings(isObject(entry) ? { command: entry.command, cmd: entry.cmd, args: entry.args } : entry);
  for (const s of strs) {
    const copy = copyOfEntry(s, "mcp");
    if (copy && (name === "load-lock" || /load-lock/.test(s))) {
      const installed =
        name === "load-lock" &&
        isObject(entry) &&
        typeof entry.command === "string" &&
        path.isAbsolute(entry.command) &&
        Array.isArray(entry.args) &&
        entry.args.length === 1 &&
        entry.args[0] === s &&
        path.isAbsolute(s) &&
        !isOtherPackage(copy);
      return { owner: installed ? "installer" : "other", copy, stale: !fs.existsSync(s) };
    }
  }
  const joined = strs.join(" ");
  if (joined.includes(PKG_NAME) || /(^|[\s/\\])load-lock(-mcp)?(\.cmd)?(\s|$)/.test(joined) || name === "load-lock") {
    return { owner: "other" };
  }
  return null;
}

/** load-lock entries under `key` (mcpServers / servers / mcp) of a JSON config. */
export function mcpServersIn(file: string, key: string, scope: Integration["scope"], cfg: unknown, prefix = ""): Integration[] {
  if (!isObject(cfg) || !isObject(cfg[key])) return [];
  const out: Integration[] = [];
  for (const [name, entry] of Object.entries(cfg[key])) {
    const m = mcpEntry(name, entry);
    if (m) out.push({ kind: "mcp", scope, file, detail: `${prefix}${key}.${name}`, ...m });
  }
  return out;
}

const QUOTED = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^']|'\\'')*'`;
/** The node path is quoted, or bare as load-lock 1.7.4 and before wrote it. */
const INSTALLER_HOOK = new RegExp(String.raw`^(?:${QUOTED}|(?:/|[A-Za-z]:[\\/])[^"'` + "`" + String.raw`$;&|<>\n]*) (${QUOTED}) hook (\S+) (\S+)$`);

/** A path quoted by `shellQuote`, or as a JSON string by load-lock 1.7.4 and before. */
function unquote(word: string): string {
  if (word.startsWith("'")) return word.slice(1, -1).replaceAll(`'\\''`, "'");
  try {
    return JSON.parse(word);
  } catch {
    return word.slice(1, -1);
  }
}

/**
 * Classify a hook command. The installer writes
 * `<node> <root>/dist/cli/main.js hook <harness> <sub>`, its paths quoted,
 * `<root>` not being another package; anything else running
 * `load-lock hook <harness> ...`, that command edited included, is `other`.
 */
export function hookCommand(cmd: string, harness: string): (EntryOwner & { sub: string }) | null {
  const m = INSTALLER_HOOK.exec(cmd);
  if (m && m[2] === harness) {
    const cli = unquote(m[1]);
    const copy = copyOfEntry(cli, "cli");
    if (copy && !isOtherPackage(copy)) return { owner: "installer", sub: m[3], copy, stale: !fs.existsSync(cli) };
  }
  const loose = new RegExp(`(${QUOTED}|\\S+)\\s+hook\\s+${harness}\\s+(\\S+)`).exec(cmd);
  if (!loose) return null;
  const program = /^["']/.test(loose[1]) ? unquote(loose[1]) : loose[1];
  const copy = copyOfEntry(program, "cli");
  if (copy ? isOtherPackage(copy) : !program.includes("load-lock")) return null;
  return { owner: "other", sub: loose[2], ...(copy ? { copy, stale: !fs.existsSync(program) } : {}) };
}

/** Collect every `command` string in a hooks structure (nested or flat). */
function hookCommands(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) hookCommands(x, out);
  else if (isObject(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (k === "command" && typeof x === "string") out.push(x);
      else hookCommands(x, out);
    }
  }
  return out;
}

/**
 * load-lock hook entries in one hooks file, one integration per copy (so a
 * second copy's hooks show up as their own line), plus foreign ones.
 */
export function hooksIn(file: string, harness: string, scope: Integration["scope"], hooks: unknown = readJson(file)?.hooks): Integration[] {
  if (!isObject(hooks)) return [];
  const groups = new Map<string, EntryOwner & { subs: string[] }>();
  for (const [event, list] of Object.entries(hooks)) {
    for (const cmd of hookCommands(list)) {
      const h = hookCommand(cmd, harness);
      if (!h) continue;
      const key = h.owner + "\0" + (h.copy ?? "");
      const g = groups.get(key) ?? { owner: h.owner, copy: h.copy, stale: h.stale, subs: [] };
      g.subs.push(`${event}:${h.sub}`);
      groups.set(key, g);
    }
  }
  return [...groups.values()].map((g) => ({
    kind: "hooks" as const,
    scope,
    file,
    detail: g.subs.join(", "),
    owner: g.owner,
    ...(g.copy ? { copy: g.copy, stale: g.stale } : {}),
  }));
}

/** The entries of one event without the installer's hooks, those the user put beside them in a group kept. */
export function withoutInstallerHooks(entries: unknown[], harness: string): unknown[] {
  const ours = (h: unknown) => isObject(h) && typeof h.command === "string" && hookCommand(h.command, harness)?.owner === "installer";
  return entries.flatMap((e) => {
    if (!isObject(e) || !Array.isArray(e.hooks)) return ours(e) ? [] : [e];
    const kept = e.hooks.filter((h: unknown) => !ours(h));
    if (kept.length === e.hooks.length) return [e];
    return kept.length ? [{ ...e, hooks: kept }] : [];
  });
}

/** SKILL.md frontmatter `name`, if any. */
function skillName(text: string): string | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return m ? /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(m[1])?.[1] : undefined;
}

/**
 * Who owns a skill directory: `ace` when ACE stamped it (`.ace.json`),
 * `installer` when it is the dir `load-lock install` writes (a real
 * directory, not a symlink to someone's checkout), else `other`.
 * `install` / `uninstall` only write or remove an `installer` dir (#89).
 */
export function skillDirOwner(dir: string, installerDir?: string): Owner {
  if (fs.existsSync(path.join(dir, ".ace.json"))) return "ace";
  if (dir !== installerDir) return "other";
  try {
    return fs.lstatSync(dir).isSymbolicLink() ? "other" : "installer";
  } catch {
    return "installer"; // not there yet: install creates it
  }
}

/**
 * Name of the Claude Code plugin (decided on #61: the plugin is not called
 * `load-lock`, so it never collides with the standalone skill). Matched as
 * `<name>@<marketplace>` in `enabledPlugins`, whatever the marketplace.
 */
export const CLAUDE_PLUGIN_NAME = "load-lock-plugin";

/**
 * load-lock skills (and ACE skills-dir plugin bundles) under a skills dir:
 * `<dir>/load-lock/SKILL.md`, or any `<dir>/<x>/SKILL.md` named load-lock.
 */
export function skillsIn(dir: string, scope: Integration["scope"], installerDir?: string): Integration[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: Integration[] = [];
  for (const n of names.sort()) {
    const d = path.join(dir, n);
    const owner = skillDirOwner(d, installerDir);
    const text = readText(path.join(d, "SKILL.md"));
    if (text !== undefined && (n === "load-lock" || skillName(text) === "load-lock")) {
      out.push({ kind: "skill", scope, file: d, detail: "SKILL.md", owner });
    }
    // ACE installs Claude plugins as skills-dir plugins (#64 Q4).
    const manifest = readJson(path.join(d, ".claude-plugin", "plugin.json"));
    if (isObject(manifest) && manifest.name === CLAUDE_PLUGIN_NAME) {
      out.push({
        kind: "plugin",
        scope,
        file: d,
        detail: `skills-dir plugin "${CLAUDE_PLUGIN_NAME}"`,
        owner: owner === "ace" ? "ace" : "other",
      });
    }
  }
  return out;
}
