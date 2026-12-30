/**
 * Claude Code: user-scope MCP server in ~/.claude.json, hooks in
 * ~/.claude/settings.json, CLAUDE.md section, skill. With the
 * load-lock-plugin enabled at user scope, install moves those loose entries
 * out instead (--legacy keeps them); the skill is never written over one it
 * didn't write (ACE).
 */
import fs from "node:fs";
import path from "node:path";
import { CLAUDE_HOOKS, claudeHooks } from "../claude-hooks.js";
import { ConfigFileError, checkMdRemoval, checkReplaceable, leftAsItIs } from "../md-section.js";
import { CLAUDE_PLUGIN_NAME, hooksIn, isObject, mcpServersIn, readJson, skillDirOwner, skillsIn } from "./entries.js";
import { isWindows } from "../../shared/transport.js";
import type { Package } from "./package.js";
import { hooksPart, mcpPart, prepareFile, removeHooks, removeOwn, sectionPart } from "./parts.js";
import { integrationsOf, unreadableConfigs } from "./scan.js";
import { activePlugin, type Ctx, type HarnessDescriptor, type Integration, type Part } from "./types.js";

const claudeDir = (c: Ctx) => path.join(c.home, ".claude");
const settingsFile = (c: Ctx) => path.join(claudeDir(c), "settings.json");

/** The user-scope MCP server. A broken ~/.claude.json, which holds much more than MCP servers, does not stop a removal when it names no entry of ours. */
function claudeJsonPart(c: Ctx): Part {
  const file = path.join(c.home, ".claude.json");
  const part = mcpPart({
    file,
    scope: "user",
    entry: (pkg) => ({ type: "stdio", command: pkg.node, args: [pkg.mcp] }),
    says: () => `MCP server "load-lock" in ${file}`,
  });
  return {
    ...part,
    remove(manual) {
      const broken = unreadableConfigs(claudeCode, c).find((u) => u.file === file && !u.mentionsLoadLock);
      return broken ? [leftAsItIs(broken)] : part.remove(manual);
    },
  };
}

/** What the plugin provides too: everything but the skill. */
function looseParts(c: Ctx): Part[] {
  const root = claudeDir(c);
  return [
    claudeJsonPart(c),
    hooksPart({
      file: settingsFile(c),
      scope: "user",
      root,
      harness: "claude-code",
      hooks: claudeHooks,
      says: (file) => `hooks (SessionStart policy, PreToolUse check of heavy commands, Stop offer wakeup, await-offer watcher, message of a queued request, SessionEnd cleanup) in ${file}`,
    }),
    sectionPart({ file: path.join(root, "CLAUDE.md"), scope: "user", root, note: "A load-lock hook wakes you when an offer arrives while you are idle.", inBash: !isWindows() }),
  ];
}

const skillsDir = (c: Ctx) => path.join(claudeDir(c), "skills");

/** The skill, never over one we didn't write, e.g. ACE's (#89). */
function skillPart(c: Ctx): Part {
  const dir = path.join(skillsDir(c), "load-lock");
  const kept = () => {
    const owner = skillDirOwner(dir, dir);
    if (owner === "installer") return undefined;
    return `kept the skill in ${dir}: ${owner === "ace" ? "managed by ACE (.ace.json), update or remove it through ACE" : "not written by load-lock install (a symlink)"}`;
  };
  return {
    configs: [],
    scan: () => skillsIn(skillsDir(c), "user", dir),
    prepare(pkg) {
      const note = kept();
      if (note) return () => [note];
      const file = path.join(dir, "SKILL.md");
      const write = prepareFile(file, fs.readFileSync(pkg.skill));
      return () => {
        write();
        return [`skill in ${file}`];
      };
    },
    remove() {
      if (!fs.existsSync(dir)) return [];
      const note = kept();
      return note ? [note] : removeOwn(dir, claudeDir(c));
    },
  };
}

function pluginsIn(file: string, scope: Integration["scope"]): Integration[] {
  const enabled = readJson(file)?.enabledPlugins;
  return Object.entries(isObject(enabled) ? enabled : {})
    .filter(([key]) => key.startsWith(CLAUDE_PLUGIN_NAME + "@"))
    .map(([key, on]) => ({ kind: "plugin", scope, file, detail: `enabledPlugins["${key}"]`, owner: "harness", enabled: on === true }));
}

/** `load-lock-plugin@<marketplace>` from an `enabledPlugins["..."]` detail. */
function pluginKey(i: Integration): string {
  return /^enabledPlugins\["(.+)"\]$/.exec(i.detail)?.[1] ?? `${CLAUDE_PLUGIN_NAME}@load-lock`;
}

/** The plugin enabled at user scope: it replaces the loose wiring everywhere (#62), project-scope enables don't. */
function userPlugin(c: Ctx): Integration | undefined {
  return pluginsIn(settingsFile(c), "user").find(activePlugin);
}

export const claudeCode: HarnessDescriptor = {
  id: "claude-code",
  aliases: ["claude"],
  provides: ["mcp", "hooks", "policy", "skill"],
  hooks: CLAUDE_HOOKS,
  mcpSlot: "mcpServers.load-lock",
  parts: (c) => [...looseParts(c), skillPart(c)],

  scanElsewhere(c) {
    const out: Integration[] = [];
    // local-scope servers live under projects[<path>] in ~/.claude.json
    const claudeJson = path.join(c.home, ".claude.json");
    const projects = readJson(claudeJson)?.projects;
    if (isObject(projects)) out.push(...mcpServersIn(claudeJson, "mcpServers", "project", projects[c.project], `projects["${c.project}"].`));
    const mcpJson = path.join(c.project, ".mcp.json");
    // ACE's MCP install patch uses a `servers` key (#64 Q4)
    for (const key of ["mcpServers", "servers"]) out.push(...mcpServersIn(mcpJson, key, "project", readJson(mcpJson)));
    const projectSettings = path.join(c.project, ".claude", "settings.json");
    out.push(...pluginsIn(settingsFile(c), "user"), ...hooksIn(projectSettings, "claude-code", "project"), ...pluginsIn(projectSettings, "project"));
    out.push(...skillsIn(path.join(c.project, ".claude", "skills"), "project"));
    return out;
  },

  // These files also name project paths: only the shapes of an entry count.
  mentions: (text) => /"load-lock"\s*:|@aron98\/load-lock|dist[\\/]+(mcp|cli)[\\/]+main\.js/.test(text),

  installInstead(c: Ctx, pkg: Package, opts) {
    const plugin = userPlugin(c);
    if (!plugin || opts.legacy) return undefined;
    refuseUneditableLoose(c);
    const writeSkill = skillPart(c).prepare(pkg, opts);
    return (notices) => {
      const left: string[] = [];
      const removed = removeClaudeLoose(c, left);
      notices.push(...left);
      return [
        `plugin ${pluginKey(plugin)} is enabled in ${plugin.file}: it provides the MCP server and hooks, so the loose ones are not installed (--legacy installs them anyway)`,
        ...(removed.length || left.length ? removed : ["no loose MCP server, hooks or CLAUDE.md section to remove"]),
        ...writeSkill(notices),
      ];
    };
  },

  installNotes(c) {
    const plugin = userPlugin(c);
    return plugin ? [`--legacy: plugin ${pluginKey(plugin)} is enabled too; harmless, but two MCP servers are registered, keep one`] : [];
  },

  // Plugin state belongs to Claude Code: point at /plugin, never edit it.
  uninstallNotes: (c) =>
    integrationsOf(claudeCode, c)
      .filter((i) => i.kind === "plugin" && i.owner === "harness")
      .map((i) => `plugin ${pluginKey(i)} (${i.file}) is managed by Claude Code and stays; to remove it too, run /plugin uninstall ${pluginKey(i)}`),
};

/** Throws when a file that holds, or may hold, the loose Claude Code entries cannot be read or replaced. */
function refuseUneditableLoose(c: Ctx): void {
  const broken = unreadableConfigs(claudeCode, c).find((u) => u.mentionsLoadLock);
  if (broken) throw new ConfigFileError(broken.file, broken.reason, ". Fix it and run this again, or remove any load-lock entry from it by hand");
  for (const i of integrationsOf(claudeCode, c)) {
    if (i.owner !== "installer") continue;
    if (i.kind === "policy") checkMdRemoval(i.file);
    else if (i.kind === "hooks" || (i.kind === "mcp" && i.scope === "user")) checkReplaceable(i.file);
  }
}

/**
 * Drop the loose Claude Code wiring (installer-shaped entries only); keep
 * the skill. Shared by `setup --yes` (`remove-loose`) and `install` when
 * the plugin is enabled (#62). Refuses, before removing anything, when one
 * of the files cannot be read or replaced; a broken one that names no entry of
 * ours is left as it is. What the user has to do goes to `manual`.
 */
export function removeClaudeLoose(c: Ctx, manual: string[]): string[] {
  refuseUneditableLoose(c);
  const unreadable = unreadableConfigs(claudeCode, c);
  const readable = looseParts(c).filter((p) => !p.configs.some((file) => unreadable.some((u) => u.file === file)));
  return [...unreadable.map(leftAsItIs), ...readable.flatMap((p) => p.remove(manual)), ...removeProjectHooks(claudeCode, c)];
}

/** Remove the installer's hooks from the project files `install` does not write to. */
export function removeProjectHooks(d: HarnessDescriptor, c: Ctx): string[] {
  return projectHookFiles(d, c).flatMap((file) => removeHooks(file, d.id));
}

/** The files, other than those `install` merges into, that hold the installer's hooks. */
export function projectHookFiles(d: HarnessDescriptor, c: Ctx): string[] {
  const own = d.parts(c).flatMap((p) => p.configs);
  const files = integrationsOf(d, c).filter((i) => i.kind === "hooks" && i.owner === "installer").map((i) => i.file);
  return [...new Set(files)].filter((file) => !own.includes(file));
}
