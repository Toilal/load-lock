/** The parts most harnesses are made of: an MCP server, hooks, a marked section, a rule file. */
import fs from "node:fs";
import path from "node:path";
import { shortPolicy } from "../../policy/text.js";
import { within } from "../../shared/paths.js";
import {
  ConfigFileError,
  checkMdSection,
  checkReplaceable,
  describeMdRemoval,
  dropEmptiedConfig,
  dropEmptiedJson,
  hasMdSection,
  mdSection,
  MD_BEGIN,
  MD_END,
  readBytes,
  readJsonConfig,
  removePath,
  unterminatedSection,
  writeFileAtomic,
  writeJsonConfig,
} from "../md-section.js";
import { hooksIn, isObject, mcpEntry, mcpServersIn, readJson, readText, withoutInstallerHooks } from "./entries.js";
import { hookLine, type Package } from "./package.js";
import type { Harness, Integration, Part } from "./types.js";

// ------------------------------------------------------------------- reading

/** Read a config for install; a refusal gives the entry to add by hand. */
export function readForInstall<T>(read: () => T, entry: () => string): T {
  try {
    return read();
  } catch (e) {
    if (!(e instanceof ConfigFileError)) throw e;
    throw new ConfigFileError(e.file, e.reason, `. Fix it and run this again, or add the load-lock entry by hand:\n${entry()}`);
  }
}

/**
 * Read a JSON config and merge our entries into it; the returned function
 * writes the result, if it changed.
 */
export function prepareJson(file: string, merge: (cfg: Record<string, any>) => void): () => void {
  return readForInstall(
    () => {
      const cfg = readJsonConfig(file) ?? {};
      const before = JSON.stringify(cfg);
      merge(cfg);
      if (JSON.stringify(cfg) === before) return () => {};
      checkReplaceable(file);
      return () => writeJsonConfig(file, cfg);
    },
    () => {
      const entry = {};
      merge(entry);
      return JSON.stringify(entry, null, 2);
    },
  );
}

/** Check a file that is wholly ours; the returned function writes it, if its content changes. */
export function prepareFile(file: string, data: string | Buffer): () => void {
  const bytes = Buffer.from(data);
  if (fs.existsSync(file) && readBytes(file).equals(bytes)) return () => {};
  checkReplaceable(file);
  return () => writeFileAtomic(file, bytes);
}

/** `parent[key]` as an object, created when absent; refuses to overwrite any other value. */
export function objectAt(file: string, parent: Record<string, any>, key: string): Record<string, any> {
  const v = (parent[key] ??= {});
  if (!isObject(v)) throw new ConfigFileError(file, `has a "${key}" key that is not an object`);
  return v;
}

/** `parent[key]` as an array, created when absent; refuses to overwrite any other value. */
export function arrayAt(file: string, parent: Record<string, any>, key: string): any[] {
  const v = (parent[key] ??= []);
  if (!Array.isArray(v)) throw new ConfigFileError(file, `has a "${key}" key that is not an array`);
  return v;
}

// ------------------------------------------------------------------ removing

/**
 * rmdir the empty directories from `dir` up to `root`, the harness's own
 * config directory, included. Without one, or outside it, nothing is removed.
 */
export function pruneEmptyDirs(dir: string, root: string | undefined): void {
  if (root === undefined) return;
  for (let d = dir; within(d, root); d = path.dirname(d)) {
    try {
      fs.rmdirSync(d);
    } catch {
      return;
    }
  }
}

/** Delete a file or directory of ours, and the directories that leaves empty. */
export function removeOwn(target: string, root: string | undefined): string[] {
  if (!fs.existsSync(target)) return [];
  removePath(target);
  pruneEmptyDirs(path.dirname(target), root);
  return [`removed ${target}`];
}

/** Write a config back without our entries, or delete it when `emptied`: nothing else was in it. */
export function writeWithout(file: string, rest: string, emptied: boolean, removed: string, root: string | undefined): string[] {
  if (emptied && dropEmptiedConfig(file, rest)) {
    pruneEmptyDirs(path.dirname(file), root);
    return [`removed ${file} (nothing else was in it)`];
  }
  if (!emptied) writeFileAtomic(file, rest);
  return [`removed ${removed} from ${file}`];
}

/** `writeWithout` for a JSON config; `keep` is for a file install never creates. */
export function writeJsonWithout(file: string, cfg: Record<string, any>, removed: string, root: string | undefined, keep = false): string[] {
  if (keep || Object.keys(cfg).length > 0) {
    writeJsonConfig(file, cfg);
  } else if (dropEmptiedJson(file, cfg)) {
    pruneEmptyDirs(path.dirname(file), root);
    return [`removed ${file} (nothing else was in it)`];
  }
  return [`removed ${removed} from ${file}`];
}

// --------------------------------------------------------------------- parts

interface Place {
  file: string;
  scope: Integration["scope"];
  /** The harness's own config directory; an uninstall never removes one above it. */
  root?: string;
}

/** `mcpServers["load-lock"]` in a JSON config. */
export function mcpPart(
  p: Place & {
    entry(pkg: Package): Record<string, unknown>;
    says(file: string): string;
    /** The file belongs to the harness: install never creates it. */
    keep?: boolean;
  },
): Part {
  return {
    configs: [p.file],
    scan: () => mcpServersIn(p.file, "mcpServers", p.scope, readJson(p.file)),
    prepare(pkg) {
      const write = prepareJson(p.file, (cfg) => {
        objectAt(p.file, cfg, "mcpServers")["load-lock"] = p.entry(pkg);
      });
      return () => {
        write();
        return [p.says(p.file)];
      };
    },
    remove() {
      const cfg = readJsonConfig(p.file);
      if (!isObject(cfg?.mcpServers) || mcpEntry("load-lock", cfg.mcpServers["load-lock"])?.owner !== "installer") return [];
      delete cfg.mcpServers["load-lock"];
      if (!p.keep && Object.keys(cfg.mcpServers).length === 0) delete cfg.mcpServers;
      return writeJsonWithout(p.file, cfg, "mcpServers.load-lock", p.root, p.keep);
    },
  };
}

/** Take the installer's hooks out of every event; the events that leaves empty, or undefined when there was none. */
function stripHooks(hooks: Record<string, any>, harness: Harness): string[] | undefined {
  let emptied: string[] | undefined;
  for (const [event, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    const kept = withoutInstallerHooks(entries, harness);
    if (JSON.stringify(kept) === JSON.stringify(entries)) continue;
    emptied ??= [];
    if (kept.length === 0) emptied.push(event);
    hooks[event] = kept;
  }
  return emptied;
}

/** Remove the installer's hooks, of any copy, from a hooks file. */
export function removeHooks(file: string, harness: Harness, root?: string, defaults: Record<string, unknown> = {}): string[] {
  const cfg = readJsonConfig(file);
  if (!cfg || !isObject(cfg.hooks)) return [];
  const emptied = stripHooks(cfg.hooks, harness);
  if (!emptied) return [];
  for (const event of emptied) delete cfg.hooks[event];
  if (Object.keys(cfg.hooks).length === 0) delete cfg.hooks;
  if (Object.entries(cfg).every(([k, v]) => defaults[k] === v)) for (const k of Object.keys(cfg)) delete cfg[k];
  return writeJsonWithout(file, cfg, "load-lock hooks", root);
}

/** Our hooks under the `hooks` key of a JSON config. */
export function hooksPart(
  p: Place & {
    harness: Harness;
    /** The entries of each event, `command` giving the command that runs `load-lock hook <harness> <sub>`. */
    hooks(command: (sub: string) => string): Record<string, unknown[]>;
    /** Top-level keys the file must have. */
    defaults?: Record<string, unknown>;
    says(file: string): string;
  },
): Part {
  return {
    configs: [p.file],
    scan: () => hooksIn(p.file, p.harness, p.scope),
    prepare(pkg) {
      const write = prepareJson(p.file, (cfg) => {
        for (const [k, v] of Object.entries(p.defaults ?? {})) cfg[k] ??= v;
        const hooks = objectAt(p.file, cfg, "hooks");
        const ours = p.hooks((sub) => hookLine(pkg, p.harness, sub));
        for (const event of Object.keys(ours)) arrayAt(p.file, hooks, event);
        const emptied = stripHooks(hooks, p.harness) ?? [];
        for (const [event, entries] of Object.entries(ours)) hooks[event].push(...entries);
        for (const event of emptied) if (hooks[event].length === 0) delete hooks[event];
      });
      return () => {
        write();
        return [p.says(p.file)];
      };
    },
    remove: () => removeHooks(p.file, p.harness, p.root, p.defaults),
  };
}

const POLICY_TITLE = "load-lock: machine-wide heavy-work budget";

export const NO_WAKEUP_NOTE = (h: string) =>
  `${h} has no hooks and no async push — there is NO idle wakeup. You discover offers at your next tool call or via a bounded wait.`;

export const FALLBACK_TIER = (h: string) =>
  `tier: MCP fallback — ${h} has no hooks and no async push, so there is no idle wakeup; offers surface at tool boundaries`;

/** The policy as a rule file of our own. */
export function policyRule(note: string): string {
  return `# ${POLICY_TITLE}\n\n${shortPolicy(note)}`;
}

/** The marked policy section of an instructions file of the harness. */
export function sectionPart(p: Place & { note?: string; inBash?: boolean }): Part {
  const section = `${MD_BEGIN}\n## ${POLICY_TITLE}\n\n${shortPolicy(p.note, p.inBash)}${MD_END}\n`;
  const detail = `${path.basename(p.file)} section`;
  return {
    configs: [],
    scan() {
      const text = readText(p.file);
      return text !== undefined && hasMdSection(text) ? [{ kind: "policy", scope: p.scope, file: p.file, detail, owner: "installer" }] : [];
    },
    prepare() {
      checkMdSection(p.file, section);
      return (notices) => {
        const written = mdSection(p.file, section);
        if (written.outcome !== "left") return [`${detail} in ${p.file}`];
        notices.push(unterminatedSection(p.file, written.line));
        return [];
      };
    },
    remove(manual) {
      const done = describeMdRemoval(p.file, `removed the load-lock section from ${p.file}`, manual);
      if (done.length && !fs.existsSync(p.file)) pruneEmptyDirs(path.dirname(p.file), p.root);
      return done;
    },
  };
}

/** A rule file that is wholly ours. */
export function rulePart(p: Place & { text: string; says(file: string): string }): Part {
  return {
    configs: [],
    scan: () => (fs.existsSync(p.file) ? [{ kind: "policy", scope: p.scope, file: p.file, detail: `rule ${path.basename(p.file)}`, owner: "installer" }] : []),
    prepare() {
      const write = prepareFile(p.file, p.text);
      return () => {
        write();
        return [p.says(p.file)];
      };
    },
    remove: () => removeOwn(p.file, p.root),
  };
}
