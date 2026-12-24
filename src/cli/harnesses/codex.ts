/**
 * Codex: ~/.codex/hooks.json (SessionStart/SubagentStart/Stop),
 * [mcp_servers.load-lock] in ~/.codex/config.toml, ~/.codex/AGENTS.md
 * section. Trust must be granted via /hooks.
 */
import path from "node:path";
import { checkReplaceable, readConfigText, writeFileAtomic } from "../md-section.js";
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
/** A real table header at line start: a comment or docs text may mention the section. */
const HEADER = /^\[mcp_servers\.("?)load-lock\1\][ \t]*(#.*)?$/m;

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
  for (const h of text.matchAll(/^\[mcp_servers\.("?)([^"\]\r\n]+)\1\][ \t]*(?:#.*)?\r?$/gm)) {
    const after = text.slice(h.index + h[0].length);
    const next = after.search(/^\s*\[/m);
    const body = next === -1 ? after : after.slice(0, next);
    const command = new RegExp(`^command\\s*=\\s*(${STRING})`, "m").exec(body)?.[1];
    const args = new RegExp(`^args\\s*=\\s*\\[\\s*(${STRING})`, "m").exec(body)?.[1];
    const m = mcpEntry(h[2], { command: parseString(command), args: [parseString(args) ?? body] });
    if (!m) continue;
    const ours = block !== undefined && h.index > block[0] && h.index < block[1];
    out.push({ kind: "mcp", scope: "user", file, detail: `[mcp_servers.${h[2]}]`, ...m, owner: ours ? "installer" : "other" });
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
          else if (!HEADER.test(text)) next = text === "" ? block : `${text}\n${block}`;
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
      const after = text.slice(found[1]);
      let before = text.slice(0, found[0]).replace(/\r?\n$/, "");
      // The line before must not end up joined with the one after.
      if (before !== "" && !before.endsWith("\n") && after !== "" && !/^\r?\n/.test(after)) before = text.slice(0, found[0]);
      const rest = before + after;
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
