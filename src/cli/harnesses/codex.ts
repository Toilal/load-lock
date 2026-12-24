/**
 * Codex: ~/.codex/hooks.json (SessionStart/SubagentStart/Stop),
 * [mcp_servers.load-lock] in ~/.codex/config.toml, ~/.codex/AGENTS.md
 * section. Trust must be granted via /hooks.
 */
import path from "node:path";
import { ConfigFileError, checkReplaceable, readConfigText, writeFileAtomic } from "../md-section.js";
import { copyOfEntry, mcpEntry, readText, skillsIn } from "./entries.js";
import type { Package } from "./package.js";
import { hooksPart, readForInstall, sectionPart, writeWithout } from "./parts.js";
import type { Ctx, HarnessDescriptor, Integration, Part } from "./types.js";

const TAG = "# load-lock (added by `load-lock install`)";
const STRING = String.raw`"(?:[^"\\\n]|\\.)*"`;
/** The table install writes, under its tag. */
const BLOCK = new RegExp(
  String.raw`^${TAG.replace(/[()]/g, "\\$&")}\r?\n\[mcp_servers\.load-lock\][ \t]*\r?\ncommand[ \t]*=[ \t]*${STRING}[ \t]*\r?\nargs[ \t]*=[ \t]*\[(${STRING})\][ \t]*(?:\r?\n|$(?![^]))`,
  "m",
);
const KEY = String.raw`(?:[\w-]+|"[^"\r\n]*"|'[^'\r\n]*')`;
const KEYS = String.raw`${KEY}(?:[ \t]*\.[ \t]*${KEY})*`;
const TABLE = new RegExp(String.raw`^[ \t]*\[[ \t]*(${KEYS})[ \t]*\][ \t]*(?:#.*)?\r?$`, "gm");
const ASSIGNMENT = new RegExp(String.raw`^[ \t]*(${KEYS})[ \t]*=`, "gm");
const keysOf = (dotted: string) => (dotted.match(new RegExp(KEY, "g")) ?? []).map((k) => k.replace(/^["']|["']$/g, ""));
const isOurName = (keys: string[]) => keys[0] === "mcp_servers" && keys[1] === "load-lock";

interface Table {
  keys: string[];
  start: number;
  /** Where its lines start, after the header. */
  body: number;
  /** The next header. */
  end: number;
}

function tablesIn(text: string): Table[] {
  const found = [...text.matchAll(TABLE)];
  return found.map((m, i) => ({ keys: keysOf(m[1]), start: m.index, body: m.index + m[0].length, end: found[i + 1]?.index ?? text.length }));
}

/** [start, end) of our table with the keys added to it, then of each of its subtables: the comments above the next header are not in it. */
function ourSpans(text: string, block: [start: number, end: number]): [start: number, end: number][] {
  const spans: [start: number, end: number][] = [];
  let last = -1;
  for (const [i, t] of tablesIn(text).entries()) {
    const main = t.start > block[0] && t.start < block[1];
    if (!main && !(t.keys.length > 2 && isOurName(t.keys))) continue;
    const from = main ? block[1] : t.body;
    const end = from + text.slice(from, t.end).replace(/(?:^[ \t]*(?:#.*)?(?:\r?\n|$(?![^])))+$(?![^])/m, "").length;
    if (last === i - 1 && spans.length) spans[spans.length - 1][1] = end;
    else spans.push([main ? block[0] : t.start, end]);
    last = i;
  }
  return spans;
}

/** Is `mcp_servers.load-lock` set, in any of the spellings of TOML? A second one makes the file invalid. */
function hasServer(file: string, text: string): boolean {
  const tables = tablesIn(text);
  if (tables.some((t) => t.keys.length === 2 && isOurName(t.keys))) return true;
  for (const t of [{ keys: [], body: 0, end: tables[0]?.start ?? text.length }, ...tables]) {
    if (t.keys.length > 1) continue;
    for (const m of text.slice(t.body, t.end).matchAll(ASSIGNMENT)) {
      const keys = [...t.keys, ...keysOf(m[1])];
      if (isOurName(keys)) return true;
      if (keys.length === 1 && keys[0] === "mcp_servers") throw new ConfigFileError(file, "has an inline `mcp_servers` value, which load-lock does not edit");
    }
  }
  return false;
}

function parseString(s: string | undefined): string | undefined {
  try {
    return s === undefined ? undefined : (JSON.parse(s) as string);
  } catch {
    return undefined;
  }
}

/** [start, end) of our table. */
function findBlock(text: string): [start: number, end: number] | undefined {
  const m = BLOCK.exec(text);
  return m && copyOfEntry(parseString(m[1]) ?? "", "mcp") ? [m.index, m.index + m[0].length] : undefined;
}

const blockOf = (pkg: Package) => `[mcp_servers.load-lock]\ncommand = ${JSON.stringify(pkg.node)}\nargs = [${JSON.stringify(pkg.mcp)}]\n`;

/** `[mcp_servers.<name>]` tables that run load-lock. */
function serversIn(file: string): Integration[] {
  const text = readText(file) ?? "";
  const block = findBlock(text);
  const out: Integration[] = [];
  for (const t of tablesIn(text)) {
    if (t.keys.length !== 2 || t.keys[0] !== "mcp_servers") continue;
    const name = t.keys[1];
    const body = text.slice(t.body, t.end);
    const command = new RegExp(`^command\\s*=\\s*(${STRING})`, "m").exec(body)?.[1];
    const args = new RegExp(`^args\\s*=\\s*\\[\\s*(${STRING})`, "m").exec(body)?.[1];
    const m = mcpEntry(name, { command: parseString(command), args: [parseString(args) ?? body] });
    if (!m) continue;
    const ours = block !== undefined && t.start > block[0] && t.start < block[1];
    out.push({ kind: "mcp", scope: "user", file, detail: `[mcp_servers.${name}]`, ...m, owner: ours ? "installer" : "other" });
  }
  return out;
}

function serverPart(file: string, root: string | undefined): Part {
  return {
    configs: [file],
    scan: () => serversIn(file),
    prepare(pkg) {
      const block = `${TAG}\n${blockOf(pkg)}`;
      const [text, next] = readForInstall(
        () => {
          const text = readConfigText(file);
          const found = findBlock(text);
          let next = text;
          if (found) next = text.slice(0, found[0]) + block + text.slice(found[1]);
          else if (!hasServer(file, text)) next = text === "" ? block : `${text}\n${block}`;
          if (next !== text) checkReplaceable(file);
          return [text, next];
        },
        () => blockOf(pkg),
      );
      return () => {
        if (next !== text) writeFileAtomic(file, next);
        if (findBlock(next)) return [`[mcp_servers.load-lock] in ${file}`];
        return [`kept [mcp_servers.load-lock] in ${file}: not written by load-lock install`];
      };
    },
    remove() {
      const text = readConfigText(file);
      const found = findBlock(text);
      if (!found) return [];
      let rest = text;
      for (const [start, end] of ourSpans(text, found).reverse()) {
        const after = rest.slice(end);
        let before = rest.slice(0, start).replace(/\r?\n$/, "");
        // The line before must not end up joined with the one after.
        if (before !== "" && !before.endsWith("\n") && after !== "" && !/^\r?\n/.test(after)) before = rest.slice(0, start);
        rest = before + after;
      }
      return writeWithout(file, rest, rest.trim() === "", "[mcp_servers.load-lock]", root);
    },
  };
}

export const codex: HarnessDescriptor = {
  id: "codex",
  provides: ["mcp", "hooks", "policy"],
  hooks: ["SessionStart:session-start", "SubagentStart:subagent-start", "Stop:stop"],
  mcpSlot: "[mcp_servers.load-lock]",

  parts(c) {
    const dir = codexHome(c);
    // Codex refuses to start without the CODEX_HOME it is given.
    const root = c.env.CODEX_HOME ? undefined : dir;
    return [
      hooksPart({
        file: path.join(dir, "hooks.json"),
        scope: "user",
        root,
        harness: "codex",
        hooks: (command) => {
          const run = (sub: string) => ({ hooks: [{ type: "command", command: command(sub) }] });
          return {
            SessionStart: [{ matcher: "startup|resume|clear|compact|fork", ...run("session-start") }],
            SubagentStart: [{ matcher: "*", ...run("subagent-start") }],
            Stop: [run("stop")],
          };
        },
        says: (file) => `hooks in ${file} (SessionStart/SubagentStart/Stop)`,
      }),
      serverPart(path.join(dir, "config.toml"), root),
      sectionPart({ file: path.join(dir, "AGENTS.md"), scope: "user", root }),
    ];
  },

  scanElsewhere: (c) => [...skillsIn(path.join(codexHome(c), "skills"), "user"), ...skillsIn(path.join(c.project, ".codex", "skills"), "project")],

  installNotes: () => ["IMPORTANT: run `/hooks` inside Codex and grant trust to the new hooks (they are inert until trusted)"],
};

function codexHome(c: Ctx): string {
  return c.env.CODEX_HOME ?? path.join(c.home, ".codex");
}
