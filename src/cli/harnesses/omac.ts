/**
 * omac: merges load-lock grants into omac's user-global sandbox profile
 * (~/.config/omac/sandbox-profiles/default.json): filesystem.allow_unix_dir
 * += <state dir>/sandbox (the sandbox socket's own directory),
 * filesystem.read += the installed package tree when load-lock lives outside
 * any granted workdir (global bun/npm installs; gotcha verified live), and
 * environment.allow_vars += "LOAD_LOCK_*".
 */
import fs from "node:fs";
import path from "node:path";
import { gitRoot, realpathOr, within } from "../../shared/paths.js";
import { PKG_NAME } from "../../shared/pkginfo.js";
import { resolveStateDir, sandboxDir } from "../../shared/transport.js";
import { ConfigFileError, readJsonConfig } from "../md-section.js";
import { isObject, isPackageDir, readJson } from "./entries.js";
import { inPrunableCache, runningPackage, type Package } from "./package.js";
import { arrayAt, objectAt, prepareJson, writeJsonWithout } from "./parts.js";
import { configHome, type Ctx, type HarnessDescriptor, type Part } from "./types.js";

// omac (verified against 0.11.0 on Linux, 0.14.0 on macOS) sandboxes agents
// with bubblewrap + Landlock on Linux / seatbelt on macOS and strips the
// harness environment, allowing through only what the user-global sandbox
// profile lists. Known profile fields
// (strict parsing — unknown fields are hard errors): top-level `workdir`,
// `network`, `filesystem`, `environment`; `workdir.access`,
// `network.allow_domain`/`deny_domain`/`allow_tcp_connect`,
// `filesystem.allow`/`read`/`write`/`allow_unix_dir`/`deny`,
// `environment.allow_vars` — all lists of strings. omac never rewrites a
// profile it has created, so the profile file is the whole extension
// point and we only ever write known fields.
const ENV_ENTRY = "LOAD_LOCK_*"; // allow_vars trailing-* prefix (verified: accepted by 0.11.0)

/**
 * The installed package tree a sandboxed CLI must be able to *read*.
 * Live-verified gotcha: a global bun/npm install grants the bin dir, but
 * the launcher resolves the dist tree under `.../node_modules/@aron98/
 * load-lock` — without a read grant the CLI dies with ERR_MODULE_NOT_FOUND
 * before ever reaching the socket. Returns the realpath of the package
 * root, or null when load-lock lives in a repo checkout / worktree: there
 * the agent's omac workdir grant already covers it, and a read grant would
 * be noise.
 */
function omacReadGrant(pkg: Package): string | null {
  const root = realpathOr(pkg.root);
  return isCheckout(root) ? null : root;
}

/**
 * Is this directory a git checkout, or part of one? Not when a `node_modules`
 * stands between it and the `.git`: it was installed there, below a clone
 * such as `~/.nvm` or Homebrew's prefix.
 */
function isCheckout(dir: string): boolean {
  const real = realpathOr(dir);
  const root = gitRoot(real);
  return root !== null && !path.relative(root, real).split(path.sep).includes("node_modules");
}

const omacDir = (c: Ctx) => path.join(configHome(c), "omac");

/** Install grants no git checkout: a grant on one is the user's. */
const isPackageTree = (entry: string, readTree: string | null) =>
  !isCheckout(entry) &&
  (entry === readTree || entry.endsWith(path.join("node_modules", PKG_NAME)) || isPackageDir(entry));

/** The grants install writes, or wrote: the whole state dir is a wider one a profile may still hold. */
const GRANTS: [section: string, key: string, isOurs: (entry: string, stateDir: string, readTree: string | null) => boolean][] = [
  ["filesystem", "allow_unix_dir", (e, stateDir) => e === stateDir || e === sandboxDir(stateDir)],
  ["filesystem", "read", (e, _, readTree) => isPackageTree(e, readTree)],
  ["environment", "allow_vars", (e) => e === ENV_ENTRY],
];

/** Our grants in a profile; a list of anything but strings holds none. */
function grantsIn(profile: Record<string, any>, c: Ctx) {
  const stateDir = resolveStateDir(c.platform, c.env);
  const readTree = omacReadGrant(runningPackage());
  return GRANTS.flatMap(([section, key, isOurs]) => {
    const list = isObject(profile[section]) ? profile[section][key] : undefined;
    if (!Array.isArray(list) || !list.every((e) => typeof e === "string")) return [];
    const kept = list.filter((e) => !isOurs(e, stateDir, readTree));
    return kept.length === list.length ? [] : [{ section, key, kept, wide: key === "allow_unix_dir" && list.includes(stateDir) }];
  });
}

/**
 * The directories that entries of the profile grant, `~`, `$VAR` and `${VAR}`
 * replaced as omac does: it skips a `~/…` that comes down to the home. One
 * that depends on the workdir of the sandbox is left out.
 */
function grantedDirs(entries: string[], c: Ctx): string[] {
  return entries.flatMap((entry) => {
    if (/\$(PWD\b|\{PWD\})/.test(entry)) return [];
    const dir = entry.replace(/^~(?=\/|$)/, () => c.home).replace(/\$(?:\{(\w+)\}|(\w+))/g, (_, braced, bare) => c.env[braced ?? bare] ?? "");
    const skipped = entry.startsWith("~/") && path.resolve(dir) === path.resolve(c.home);
    return path.isAbsolute(dir) && !skipped ? [dir] : [];
  });
}

/**
 * The tree of the running copy, when install would grant it and the profile
 * does not; nothing with a list that install refuses. A cache copy only takes the
 * place of copies that are all gone.
 */
function ungrantedTree(profile: Record<string, any>, c: Ctx): string | undefined {
  const tree = omacReadGrant(runningPackage());
  if (!tree) return undefined;
  const list: unknown = profile.filesystem?.read ?? [];
  if (!Array.isArray(list) || !list.every((e) => typeof e === "string")) return undefined;
  const { allow } = profile.filesystem ?? {};
  const readable = Array.isArray(allow) ? [...list, ...allow.filter((e) => typeof e === "string")] : list;
  const granted = grantedDirs(readable, c);
  if (granted.some((e) => within(tree, realpathOr(e)))) return undefined;
  if (!inPrunableCache(tree, c.platform, c.env)) return tree;
  const copies = granted.filter((e) => isPackageTree(e, null) || isPackageDir(e));
  return copies.length && !copies.some(isPackageDir) ? tree : undefined;
}

/** Read grants on a path that is gone, which may have been a copy of load-lock. */
function goneTrees(profile: Record<string, any> | undefined): string[] {
  const list: unknown = profile?.filesystem?.read;
  if (!Array.isArray(list)) return [];
  return list.filter((e) => typeof e === "string" && path.isAbsolute(e) && !isPackageTree(e, null) && !fs.existsSync(e));
}

/** Append to the list section[key]; refuses one that is not of strings instead of mangling it. */
function addGrant(file: string, section: Record<string, any>, key: string, entry: string): string[] {
  const list = arrayAt(file, section, key);
  if (!list.every((e) => typeof e === "string")) throw new ConfigFileError(file, `has a "${key}" key that is not an array of strings`);
  if (list.includes(entry)) return [];
  list.push(entry);
  return [entry];
}

function grantsPart(c: Ctx): Part {
  const file = path.join(omacDir(c), "sandbox-profiles", "default.json");
  return {
    configs: [file],
    scan() {
      const profile = readJson(file);
      const grants = isObject(profile) ? grantsIn(profile, c) : [];
      if (!grants.length) return [];
      const detail = grants.map((g) => `${g.section}.${g.key}`).join(", ");
      const ungranted = ungrantedTree(profile, c);
      return [
        {
          kind: "grants",
          scope: "user",
          file,
          detail,
          owner: "installer",
          ...(grants.some((g) => g.wide) ? { wide: true } : {}),
          ...(ungranted ? { ungranted } : {}),
        },
      ];
    },
    prepare(pkg) {
      const existed = fs.existsSync(file);
      const stateDir = resolveStateDir(c.platform, c.env);
      const socketDir = sandboxDir(stateDir);
      const readTree = omacReadGrant(pkg);
      let grants: string[] = [];
      let narrowed = false;
      let goneCopies: string[] = [];
      const write = prepareJson(file, (profile) => {
        const filesystem = objectAt(file, profile, "filesystem");
        grants = addGrant(file, filesystem, "allow_unix_dir", socketDir);
        narrowed = filesystem.allow_unix_dir.includes(stateDir);
        if (narrowed) filesystem.allow_unix_dir = filesystem.allow_unix_dir.filter((e: string) => e !== stateDir);
        if (readTree) {
          grants.push(...addGrant(file, filesystem, "read", readTree));
          goneCopies = filesystem.read.filter((e: string) => isPackageTree(e, null) && path.isAbsolute(e) && !fs.existsSync(e));
          if (goneCopies.length) filesystem.read = filesystem.read.filter((e: string) => !goneCopies.includes(e));
        }
        grants.push(...addGrant(file, objectAt(file, profile, "environment"), "allow_vars", ENV_ENTRY));
      });
      return () => {
        write();
        const actions: string[] = [];
        if (!existed) actions.push(`created ${file} (omac's user-global sandbox profile)`);
        else if (grants.length || narrowed || goneCopies.length) actions.push(`grants merged into ${file}`);
        else actions.push(`all grants already present in ${file} — nothing to do`);
        for (const g of grants) {
          if (g === ENV_ENTRY) {
            actions.push(`environment.allow_vars += "${ENV_ENTRY}" (prefix pattern; passes the LOAD_LOCK_* vars through the sandbox env filter)`);
          } else if (g === socketDir) {
            actions.push(`filesystem.allow_unix_dir += ${socketDir} (the sandbox socket's own directory; the rest of the state dir is not granted)`);
          } else {
            actions.push(`filesystem.read += ${g} (installed package tree — the bin-dir grant alone is not enough; without this the CLI dies with ERR_MODULE_NOT_FOUND before reaching the socket)`);
          }
        }
        if (narrowed) actions.push(`filesystem.allow_unix_dir -= ${stateDir} (replaced by ${socketDir})`);
        for (const tree of goneCopies) actions.push(`filesystem.read -= ${tree} (a copy of load-lock that is gone, replaced by ${readTree})`);
        if (!readTree) actions.push(`skipped filesystem.read: load-lock lives in a repo checkout (${pkg.root}) — the omac workdir grant already covers it`);
        return actions;
      };
    },
    remove() {
      const profile = readJsonConfig(file);
      const grants = profile ? grantsIn(profile, c) : [];
      const kept = goneTrees(profile).map(
        (e) => `kept filesystem.read ${e} in ${file}: nothing is there any more to tell whether it was a copy of load-lock, remove it by hand if it was`,
      );
      if (!profile || !grants.length) return kept;
      for (const { section, key, kept: rest } of grants) {
        if (rest.length) profile[section][key] = rest;
        else delete profile[section][key];
        if (Object.keys(profile[section]).length === 0) delete profile[section];
      }
      return [...writeJsonWithout(file, profile, "load-lock grants", omacDir(c)), ...kept];
    },
  };
}

export const omac: HarnessDescriptor = {
  id: "omac",
  provides: ["grants"],
  parts: (c) => [grantsPart(c)],
  installNotes: () => [
    "client-only is automatic inside omac (load-lock >= 1.7.3): clients that see omac's sandbox markers " +
      "(OMAC_FACADE_TOKEN / OMAC_SOCKET) never spawn a daemon, so the daemon must run on the host " +
      "(e.g. load-lock service start); sidecars run on the host without those markers and keep auto-spawning. " +
      "LOAD_LOCK_NO_SPAWN=1 is no longer needed (LOAD_LOCK_NO_SPAWN=0 explicitly re-enables spawning)",
    "optional, set in the shell that launches omac (the grants only allow the names through): " +
      "LOAD_LOCK_LABEL_PREFIX=omac (dashboard shows holders as omac:<label>); " +
      "LOAD_LOCK_SOCKET only if the default <state dir>/sandbox/daemon.sock is not what the sandbox sees",
    "the host daemon must be one that opens the sandbox socket: after upgrading load-lock, run " +
      "`load-lock service restart` on the host before starting the sandbox",
    "label prefixes need load-lock >= 1.2.0 on BOTH ends: a daemon started before v1.2.0 " +
      "silently strips the unknown labelPrefix field — upgrade and restart the daemon (load-lock service restart)",
  ],
};
