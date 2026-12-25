/** What a harness is to `install`, `uninstall`, `setup` and `doctor`: one descriptor per harness. */
import os from "node:os";
import path from "node:path";
import type { Package } from "./package.js";

export const HARNESSES = [
  "claude-code",
  "opencode",
  "codex",
  "cursor",
  "gemini-cli",
  "copilot-cli",
  "cline",
  "roo-code",
  "goose",
  "omac",
] as const;
export type Harness = (typeof HARNESSES)[number];

export type IntegrationKind = "plugin" | "hooks" | "mcp" | "policy" | "skill" | "grants";

/**
 * Who wrote the entry: `installer` = `load-lock install` (exact shape it
 * writes, whatever copy it points at), `harness` = the harness's own plugin
 * state (e.g. Claude Code `enabledPlugins`), `ace` = an ACE install
 * (`.ace.json` stamp next to it), `other` = anything else (manual edits, npx
 * entries, foreign tools).
 */
export type Owner = "installer" | "harness" | "ace" | "other";

export interface Integration {
  kind: IntegrationKind;
  scope: "user" | "project";
  /** File (or directory) the entry lives in. */
  file: string;
  /** Short description of the entry (key, events, ...). */
  detail: string;
  owner: Owner;
  /** Package root of the load-lock copy the entry runs, when it names one. */
  copy?: string;
  /** True when that copy no longer exists on disk. */
  stale?: boolean;
  /** Plugins only: the harness's enabled flag. */
  enabled?: boolean;
  /** omac grants only: the whole state dir is granted, not just the sandbox socket's directory. */
  wide?: boolean;
  /** omac grants only: the package root of the running copy, when the sandbox needs a read grant on it and has none. */
  ungranted?: string;
  /** OpenCode plugins only: the load-lock version the entry pins or points at, when known. */
  version?: string | null;
  /** OpenCode plugins only: the harness does not load it; `install` replaces it. */
  legacy?: boolean;
}

/** A plugin entry the harness will actually load (ACE skills-dir plugins are unverified, #63). */
export function activePlugin(i: Integration): boolean {
  return i.kind === "plugin" && i.owner !== "ace" && i.enabled !== false && !i.legacy && i.stale !== true;
}

/** Where the harness configs are looked up. */
export interface Ctx {
  home: string;
  project: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

export interface CtxOptions {
  project: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export function ctxOf(opts: CtxOptions): Ctx {
  return {
    home: opts.home ?? os.homedir(),
    project: path.resolve(opts.project),
    env: opts.env ?? process.env,
    platform: opts.platform ?? process.platform,
  };
}

/** XDG-ish config home (~/.config on Linux/macOS default). */
export function configHome(c: Ctx): string {
  const xdg = c.env.XDG_CONFIG_HOME;
  return xdg && xdg.trim() ? path.resolve(xdg) : path.join(c.home, ".config");
}

export type OpenCodePin = "path" | "version" | "none";

/** The options of `install` that change what a harness gets. */
export interface HarnessOptions {
  /** claude-code: install the loose wiring even when the plugin is enabled (#62). */
  legacy?: boolean;
  /** opencode (#110); default `path`, or `version` from a cache copy. */
  pin?: OpenCodePin;
}

/** What a part is given besides the options of the user. */
export interface PrepareOptions extends HarnessOptions {
  /** The package roots a harness may run: those its entries name, and those installed where it finds them itself. */
  copiesInUse(): string[];
}

/** Writes what was prepared and says what it did; what the user has to do goes to `notices`. */
export type Write = (notices: string[]) => string[];

/** One thing `install` writes: an entry, a section or a file of its own. */
export interface Part {
  /** The config files it merges into, which must be readable. */
  configs: string[];
  /** Throws a ConfigFileError on a config that can be read but that install refuses: an UneditableConfigError when the harness can use it. */
  checkConfigs?(): void;
  scan(): Integration[];
  /**
   * Reads and checks its file, and writes nothing. `install` prepares every
   * part before it writes the first one, so that a refusal never leaves a
   * harness half installed.
   */
  prepare(pkg: Package, opts: PrepareOptions): Write;
  /** Removes what an install of any copy wrote, and says so; what the user has to do goes to `manual`. Throws a ConfigFileError when it cannot. */
  remove(manual: string[]): string[];
}

export interface HarnessDescriptor {
  id: Harness;
  aliases?: string[];
  /** What `install` provides. */
  provides: IntegrationKind[];
  /** Every hook `install` writes, as `<event>:<sub>`. */
  hooks?: string[];
  /** The MCP slot `install` writes (an `other` entry there would be overwritten). */
  mcpSlot?: string;
  /** `install` writes into the project, not the user's config. */
  projectScoped?: boolean;
  parts(c: Ctx): Part[];
  /** load-lock entries in places `install` does not write to. */
  scanElsewhere?(c: Ctx): Integration[];
  /** May the text of an unreadable config hold our entries? By default, when it names load-lock. */
  mentions?(text: string): boolean;
  /** Runs instead of the install of every part; undefined when they are to be installed. */
  installInstead?(c: Ctx, pkg: Package, opts: PrepareOptions): Write | undefined;
  /** Said at the end of an install. */
  installNotes?(c: Ctx, pkg: Package): string[];
  /** Said at the end of an uninstall. */
  uninstallNotes?(c: Ctx): string[];
}
