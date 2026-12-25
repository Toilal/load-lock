/**
 * OpenCode: registers load-lock in the `plugins` array of
 * ~/.config/opencode/opencode.json, tied to the copy that runs install (#110):
 * by default its absolute package root (OpenCode loads it in place, nothing
 * downloaded), or the exact version when that copy sits in a cache (npx /
 * opencode); `--pin version|none` overrides. OpenCode 2.x treats an absolute
 * entry as a local plugin (loaded from that directory via its package.json
 * `exports`) and anything else as an npm spec it installs into
 * <cache>/opencode/npm/<spec>/.
 */
import fs from "node:fs";
import path from "node:path";
import { PKG_NAME } from "../../shared/pkginfo.js";
import { UsageError } from "../args.js";
import { thisCopy } from "../copies.js";
import { checkReplaceable, readJsonConfig } from "../md-section.js";
import { isObject, mcpServersIn, readJson, sameFile, skillsIn } from "./entries.js";
import { inPrunableCache, type Package } from "./package.js";
import { arrayAt, prepareJson, removeOwn, writeJsonWithout } from "./parts.js";
import { configHome, type Ctx, type HarnessDescriptor, type HarnessOptions, type Integration, type Owner, type Part } from "./types.js";

export type OpenCodePin = "path" | "version" | "none";

/**
 * The `plugins` entry for this copy (#110):
 *  - `path`    : the absolute package root. OpenCode loads it in place, so
 *                the plugin is always the copy the CLI runs; `npm i -g` /
 *                `load-lock update` replace that directory and the plugin
 *                follows on the next OpenCode start. Nothing is downloaded
 *                (works with no registry access, e.g. in an omac sandbox).
 *  - `version` : `@aron98/load-lock@<this version>`. OpenCode downloads it
 *                once into <cache>/opencode/npm/@aron98/load-lock@<v>/ and,
 *                the spec being exact, never refreshes it.
 *  - `none`    : the bare name: OpenCode installs latest and refreshes it
 *                on its own schedule.
 */
export function openCodeEntry(pin: OpenCodePin, root: string): string {
  if (pin === "path") return root;
  if (pin === "none") return PKG_NAME;
  const version = readJson(path.join(root, "package.json"))?.version;
  if (typeof version !== "string" || !version) throw new Error(`install: cannot read this copy's version from ${root}/package.json (needed for --pin version)`);
  return `${PKG_NAME}@${version}`;
}

function pinOf(pkg: Package, opts: HarnessOptions): OpenCodePin {
  if (opts.pin === undefined) return inPrunableCache(pkg.root) ? "version" : "path";
  if (opts.pin === "path" || opts.pin === "version" || opts.pin === "none") return opts.pin;
  throw new UsageError(`install: --pin must be path, version or none (got "${opts.pin}")`);
}

/** `@aron98/load-lock@<exact version>`; group 1 is the version. */
const EXACT_PIN = /^@aron98\/load-lock@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/**
 * Is `p` an absolute path to a load-lock package root? A missing directory
 * counts when its path ends in `@aron98/load-lock` (a removed global
 * install), so a stale entry is still recognised and can be removed.
 */
function isLoadLockDir(p: string): boolean {
  if (!path.isAbsolute(p)) return false;
  if (fs.existsSync(p)) return readJson(path.join(p, "package.json"))?.name === PKG_NAME;
  return p.split(/[\\/]+/).slice(-2).join("/") === PKG_NAME;
}

const stubOf = (dir: string) => path.join(dir, "plugins", "load-lock");

/** Is this `plugins` entry of `<dir>/opencode.json` one an install writes (any `--pin`), or wrote (a local stub)? */
function isInstallerEntry(p: unknown, dir: string): boolean {
  return typeof p === "string" && (p === stubOf(dir) || p === PKG_NAME || EXACT_PIN.test(p) || isLoadLockDir(p));
}

const openCodeDir = (c: Ctx) => path.join(configHome(c), "opencode");

/** Where OpenCode looks without XDG_CONFIG_HOME, when that is another directory: it reads nothing there. */
function unreadDir(c: Ctx): string | undefined {
  const dir = path.join(c.home, ".config", "opencode");
  return dir === openCodeDir(c) ? undefined : dir;
}

function pluginsOf(file: string, scope: Integration["scope"], cfg: unknown = readJson(file)): Integration[] {
  if (!isObject(cfg)) return [];
  const out: Integration[] = [];
  const stub = stubOf(path.dirname(file));
  // the installer writes `plugins` (OpenCode 2.x); `plugin` is the 1.x key
  for (const key of ["plugin", "plugins"]) {
    if (!Array.isArray(cfg[key])) continue;
    const mine = key === "plugins" && scope === "user";
    for (const p of cfg[key]) {
      if (typeof p !== "string") continue;
      if (p === stub) {
        out.push({ kind: "plugin", scope, file, detail: `${key}: legacy stub ${p}`, owner: "installer", stale: !fs.existsSync(p), legacy: true });
      } else if (p === PKG_NAME || p.startsWith(PKG_NAME + "@")) {
        const pinned = EXACT_PIN.exec(p)?.[1];
        const owner: Owner = mine && (p === PKG_NAME || !!pinned) ? "installer" : "other";
        out.push({ kind: "plugin", scope, file, detail: `${key}: "${p}"`, owner, ...(pinned ? { version: pinned } : {}) });
      } else if (isLoadLockDir(p)) {
        const stale = !fs.existsSync(p);
        const version = stale ? null : (readJson(path.join(p, "package.json"))?.version ?? null);
        out.push({ kind: "plugin", scope, file, detail: `${key}: local copy ${p}`, owner: mine ? "installer" : "other", copy: p, stale, version });
      }
    }
  }
  return out;
}

function removeEntries(dir: string): string[] {
  const file = path.join(dir, "opencode.json");
  const cfg = readJsonConfig(file);
  if (!Array.isArray(cfg?.plugins)) return [];
  const kept = cfg.plugins.filter((p: unknown) => !isInstallerEntry(p, dir));
  if (kept.length === cfg.plugins.length) return [];
  if (kept.length) cfg.plugins = kept;
  else delete cfg.plugins;
  return writeJsonWithout(file, cfg, "the plugins entry", dir);
}

function entryPart(c: Ctx): Part {
  const dir = openCodeDir(c);
  const file = path.join(dir, "opencode.json");
  return {
    configs: [file],
    scan: () => pluginsOf(file, "user"),
    prepare(pkg, opts) {
      const pin = pinOf(pkg, opts);
      const entry = openCodeEntry(pin, pkg.root);
      let replaced: unknown[] = [];
      const write = prepareJson(file, (cfg) => {
        const plugins = arrayAt(file, cfg, "plugins");
        replaced = plugins.filter((p) => isInstallerEntry(p, dir) && p !== entry);
        cfg.plugins = [...plugins.filter((p) => !isInstallerEntry(p, dir) && p !== entry), entry];
      });
      return () => {
        write();
        return [
          ...(!opts.pin && pin === "version" ? [`this copy lives in an npx/opencode cache (${pkg.root}); pinning its version instead of its path`] : []),
          `plugins entry "${entry}" in ${file} (--pin ${pin})`,
          ...(replaced.length ? [`(replaced ${replaced.map((p) => JSON.stringify(p)).join(", ")})`] : []),
        ];
      };
    },
    remove: () => removeEntries(dir),
  };
}

/** The local stub of a pre-publish install, whose file: symlink dependency bun does not resolve. */
function stubPart(dir: string): Part {
  const stub = stubOf(dir);
  return {
    configs: [],
    scan: () => (fs.existsSync(stub) ? [{ kind: "plugin", scope: "user", file: stub, detail: "legacy plugin stub dir", owner: "installer", legacy: true }] : []),
    prepare: () => () => removeOwn(stub, dir),
    remove: () => removeOwn(stub, dir),
  };
}

/** Our entry in a config OpenCode does not read, as XDG_CONFIG_HOME names another; links may lead both to one file. */
function unreadPart(c: Ctx, dir: string): Part {
  const file = path.join(dir, "opencode.json");
  const isRead = () => sameFile(file, path.join(openCodeDir(c), "opencode.json"));
  return {
    configs: [],
    scan: () =>
      (isRead() ? [] : pluginsOf(file, "user"))
        .filter((i) => i.owner === "installer")
        .map((i) => ({ ...i, detail: `${i.detail} (not read: XDG_CONFIG_HOME is set)`, legacy: true })),
    prepare() {
      const plugins = isRead() ? undefined : readJson(file)?.plugins;
      if (!Array.isArray(plugins) || !plugins.some((p) => isInstallerEntry(p, dir))) return () => [];
      checkReplaceable(file);
      return () => (isRead() ? [] : removeEntries(dir));
    },
    remove: () => removeEntries(dir),
  };
}

export const openCode: HarnessDescriptor = {
  id: "opencode",
  provides: ["plugin"],

  parts(c) {
    const unread = unreadDir(c);
    return [stubPart(openCodeDir(c)), entryPart(c), ...(unread ? [stubPart(unread), unreadPart(c, unread)] : [])];
  },

  scanElsewhere(c) {
    const userFile = path.join(openCodeDir(c), "opencode.json");
    const file = path.join(c.project, "opencode.json");
    return [
      ...mcpServersIn(userFile, "mcp", "user", readJson(userFile)),
      ...pluginsOf(file, "project"),
      ...mcpServersIn(file, "mcp", "project", readJson(file)),
      ...skillsIn(path.join(openCodeDir(c), "skills"), "user"),
      ...skillsIn(path.join(c.project, ".opencode", "skills"), "project"),
    ];
  },

  // An entry may be the bare path of this copy, whatever its name.
  mentions(text) {
    const self = thisCopy()?.path;
    return (!!self && text.includes(self)) || /load-lock|LOAD_LOCK_/.test(text);
  },

  installNotes: () => ["restart or reload your opencode service to load the plugin"],
};
