/**
 * Goose: extensions.load-lock (type: stdio) merged into
 * ~/.config/goose/config.yaml, marked section in the global hints file
 * ~/.config/goose/.goosehints. MCP-fallback tier: no hooks.
 */
import path from "node:path";
import { ConfigFileError, checkReplaceable, readConfigText, writeFileAtomic } from "../md-section.js";
import { mcpEntry, readText, type EntryOwner } from "./entries.js";
import type { Package } from "./package.js";
import { FALLBACK_TIER, NO_WAKEUP_NOTE, readForInstall, sectionPart, writeWithout } from "./parts.js";
import { configHome, type Ctx, type HarnessDescriptor, type Integration, type Part } from "./types.js";

// goose config.yaml is YAML. Rather than a full parser (a new dependency, and
// a formatting-destroying one), we do a careful line-oriented block-mapping
// merge for the one key we touch (`extensions`), and refuse anything we do
// not understand (flow style) instead of guessing.
const GOOSE_BEGIN = "# load-lock:begin (managed by `load-lock install`)";
const GOOSE_END = "# load-lock:end";
const GOOSE_HEADER_TAG = "# load-lock-created (managed by `load-lock install`)";

function gooseBlockLines(pkg: Package, indent = "  "): string[] {
  return [
    GOOSE_BEGIN,
    "load-lock:",
    "  type: stdio",
    "  name: load-lock",
    "  enabled: true",
    `  cmd: ${JSON.stringify(pkg.node)}`,
    `  args: [${JSON.stringify(pkg.mcp)}]`,
    GOOSE_END,
  ].map((line) => indent + line);
}

/** The indent of the extensions already there: YAML wants the same for all. */
function gooseChildIndent(lines: string[], extIdx: number): string | undefined {
  const next = lines.slice(extIdx + 1).find((l) => /^\s*[^\s#]/.test(l));
  return next === undefined ? undefined : /^ +/.exec(next)?.[0];
}

/** Index, among the lines between two markers, of the first one outside the `load-lock` child; -1 when there is none. */
function gooseForeignLine(block: string[]): number {
  const isKey = (l: string) => /^\s*[^\s#]/.test(l);
  const first = block.findIndex(isKey);
  if (first === -1 || !/^\s+(["']?)load-lock\1\s*:/.test(block[first])) return first;
  const indent = block[first].search(/\S/);
  return block.findIndex((l, i) => i > first && isKey(l) && l.search(/\S/) <= indent);
}

const indentOf = (line: string) => line.search(/\S/);
const isContent = (line: string) => /^\s*[^\s#]/.test(line);

const STRING = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'`;
const PLAIN_START = "[^\\s\\[\\]{},&*!|>%@`\"'#?:-]";
const COMMENT = String.raw`[ \t]*(?:[ \t]#.*)?`;
const SCALAR = new RegExp(String.raw`^(${STRING}|${PLAIN_START}(?:[^:#]|:(?=\S)|(?<=\S)#)*?)${COMMENT}$`);
const FLOW_ITEM = String.raw`(?:${STRING}|${PLAIN_START}(?:[^:#,\[\]{}]|:(?=[^\s,\[\]{}])|(?<=\S)#)*)`;
const FLOW_LIST = new RegExp(String.raw`^\[[ \t]*(${FLOW_ITEM}(?:,[ \t]*${FLOW_ITEM})*)[ \t]*,?[ \t]*\]${COMMENT}$`);
const FIELD = /^(["']?)([\w-]+)\1[ \t]*:(?:[ \t]+(.*))?$/;
const QUOTED = new RegExp(STRING, "g");
const ANCHOR = /(?:^|[\s,[{])&\S/;

/** A YAML string on one line; undefined when it is anything else. */
function scalarOf(text: string): string | undefined {
  const word = SCALAR.exec(text)?.[1];
  if (word === undefined) return undefined;
  if (word.startsWith("'")) return word.slice(1, -1).replaceAll("''", "'");
  if (!word.startsWith('"')) return word;
  try {
    return JSON.parse(word.replace(/\\(?:x([0-9a-fA-F]{2})|[^])/g, (escape, hex?: string) => (hex ? `\\u00${hex}` : escape))) as string;
  } catch {
    return undefined;
  }
}

function flowListOf(text: string): (string | undefined)[] | undefined {
  const items = FLOW_LIST.exec(text)?.[1].match(new RegExp(FLOW_ITEM, "g"));
  return items?.map((item) => scalarOf(item.trim()));
}

/** End of the entry whose name is on line `start`: past its last line, comments indented as a part of it included. */
function gooseEntryEnd(lines: string[], start: number): number {
  const indent = indentOf(lines[start]);
  let end = start + 1;
  for (let i = start + 1; i < lines.length; i++) {
    const deeper = indentOf(lines[i]) > indent;
    if (isContent(lines[i]) && !deeper) break;
    if (deeper && (isContent(lines[i]) || end === i)) end = i + 1;
  }
  return end;
}

interface GooseCommand {
  command?: string;
  args?: string[];
  /** Nothing in the entry is of a form that this reader does not know. */
  certain: boolean;
}

/** What the entry whose name is on line `start` runs, as far as it can be read. */
function gooseCommand(lines: string[], start: number): GooseCommand {
  const name = FIELD.exec(lines[start].trim());
  const body = lines.slice(start + 1, gooseEntryEnd(lines, start)).filter(isContent);
  if (!name || (name[3] ?? "").replace(/^#.*/, "") !== "" || !body.length) return { certain: false };
  let certain = !body.some((l) => /^ *\t/.test(l) || ANCHOR.test(l.replace(QUOTED, '""')));
  const indent = indentOf(body[0]);
  const values = new Map<string, { value: string; below: string[] }>();
  let last: { value: string; below: string[] } | undefined;
  for (const line of body) {
    const text = line.trim();
    if (indentOf(line) > indent || (indentOf(line) === indent && /^-\s/.test(text))) {
      if (last) last.below.push(text);
      else certain = false;
      continue;
    }
    const field = FIELD.exec(text);
    if (indentOf(line) < indent || !field || values.has(field[2])) {
      certain = false;
      last = undefined;
      continue;
    }
    last = { value: (field[3] ?? "").replace(/^#.*/, ""), below: [] };
    values.set(field[2], last);
  }
  const command = values.get("cmd");
  const list = values.get("args");
  const args =
    list?.value === ""
      ? list.below.map((l) => (/^-\s/.test(l) ? scalarOf(l.slice(1).trim()) : undefined))
      : list && !list.below.length
        ? flowListOf(list.value)
        : undefined;
  return {
    command: command && !command.below.length ? scalarOf(command.value) : undefined,
    args: args?.every((a) => a !== undefined) ? args : undefined,
    certain,
  };
}

const entryOwner = (lines: string[], start: number): EntryOwner => mcpEntry("load-lock", gooseCommand(lines, start)) ?? { owner: "other" };

const isMarked = (lines: string[], start: number) => lines[start - 1]?.trim() === GOOSE_BEGIN;

/** The lines that name `load-lock` right under `extensions:`, and that header, when the file has only one. */
function gooseNamed(lines: string[]): { header: number; named: number[] } | undefined {
  const headers = lines.flatMap((l, i) => (/^(["']?)extensions\1\s*:/.test(l) ? [i] : []));
  if (headers.length !== 1 || !/^extensions:\s*(#.*)?$/.test(lines[headers[0]])) return undefined;
  const [header] = headers;
  const named: number[] = [];
  let indent: number | undefined;
  for (let i = header + 1; i < lines.length && !/^[^\s#]/.test(lines[i]); i++) {
    if (!isContent(lines[i])) continue;
    indent ??= indentOf(lines[i]);
    if (indentOf(lines[i]) === indent && /^ +(["']?)load-lock\1[ \t]*:(?:\s|$)/.test(lines[i])) named.push(i);
  }
  return { header, named };
}

/** Our entry without its markers, as a tool that writes the YAML again leaves it. */
function gooseUnmarked(lines: string[]): { header: number; start: number; end: number } | undefined {
  const found = gooseNamed(lines);
  const [start, ...others] = found?.named.filter((i) => !isMarked(lines, i)) ?? [];
  if (!found || start === undefined || others.length || !gooseCommand(lines, start).certain || entryOwner(lines, start).owner !== "installer") return undefined;
  return { header: found.header, start, end: gooseEntryEnd(lines, start) };
}

/** Remove our marked child block(s) from a goose config.yaml text; throws a ConfigFileError when a marker is unpaired, or a pair holds more than our child: what is ours is unknown. */
function gooseRemoveMarked(file: string, lines: string[]): string[] {
  const damaged = (what: string) => new ConfigFileError(file, `has a damaged load-lock block, to restore or remove by hand (${what})`);
  const unterminated = (begin: number) => damaged(`the begin marker on line ${begin + 1} has no end marker, "${GOOSE_END}", after it`);
  const out: string[] = [];
  let begin = -1;
  for (const [i, line] of lines.entries()) {
    const content = line.trim();
    if (content === GOOSE_BEGIN) {
      if (begin !== -1) throw unterminated(begin);
      begin = i;
    } else if (content === GOOSE_END) {
      if (begin === -1) throw damaged(`the end marker on line ${i + 1} has no begin marker, "${GOOSE_BEGIN}", before it`);
      const foreign = gooseForeignLine(lines.slice(begin + 1, i));
      if (foreign !== -1) throw damaged(`line ${begin + 2 + foreign}, between its markers, is not part of it`);
      begin = -1;
    } else if (begin === -1) {
      out.push(line);
    }
  }
  if (begin !== -1) throw unterminated(begin);
  return out;
}

/**
 * Remove an unmarked `load-lock:` child block under `extensions:` (pre-existing
 * name collision) so we never write a duplicate YAML key. Only touches the
 * `load-lock` child; sibling extensions are preserved.
 */
function gooseRemoveCollidingChild(lines: string[], extIdx: number): string[] {
  const childRe = /^(\s+)load-lock:\s*(#.*)?$/;
  for (let i = extIdx + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i])) break; // left the extensions block
    const m = childRe.exec(lines[i]);
    if (m) {
      const indent = m[1].length;
      let j = i + 1;
      while (j < lines.length && (lines[j].trim() === "" || new RegExp(`^\\s{${indent + 1},}\\S`).test(lines[j]))) j++;
      while (j > i + 1 && lines[j - 1].trim() === "") j--; // keep trailing blank separators
      lines.splice(i, j - i);
      break;
    }
  }
  return lines;
}

/**
 * Remove the `extensions:` header at `idx` when it has no children, and the
 * separator blank we own immediately before it, when the header sits at end of
 * file, so an install/uninstall round-trip restores the user's bytes exactly.
 */
function gooseDropChildlessHeader(lines: string[], idx: number): string[] {
  for (let i = idx + 1; i < lines.length && !/^[^\s#]/.test(lines[i]); i++) {
    if (isContent(lines[i])) return lines;
  }
  lines.splice(idx, 1);
  if (idx > 0 && lines[idx - 1].trim() === "" && lines.slice(idx).every((l) => l.trim() === "")) lines.splice(idx - 1, 1);
  return lines;
}

/** Remove our entry, marked or not, and the header it leaves empty: one tagged as ours, or one that lost its comments with the entry. */
function gooseRemoveOurs(file: string, text: string): string[] {
  const lines = gooseRemoveMarked(file, text.split("\n"));
  const unmarked = gooseUnmarked(lines);
  if (unmarked) {
    lines.splice(unmarked.start, unmarked.end - unmarked.start);
    const below = lines.slice(unmarked.header + 1);
    const next = below.findIndex((l) => l.trim() !== "");
    const bare = lines[unmarked.header].trim() === "extensions:" && (next === -1 || isContent(below[next]));
    return bare || lines[unmarked.header].trim() === `extensions: ${GOOSE_HEADER_TAG}` ? gooseDropChildlessHeader(lines, unmarked.header) : lines;
  }
  const tagged = lines.indexOf(`extensions: ${GOOSE_HEADER_TAG}`);
  return tagged === -1 ? lines : gooseDropChildlessHeader(lines, tagged);
}

/** Merge/replace the `extensions.load-lock` stdio entry in goose config.yaml text. */
function gooseUpsertExtension(file: string, text: string, pkg: Package): string {
  // NOTE: [ \t]* (not \s*) — \s would span the newline and misread the first
  // block-mapping child as a flow-style value on the header line.
  const flow = /^extensions:[ \t]*[^\s#]/m.exec(text);
  if (flow) {
    throw new ConfigFileError(file, "has an `extensions:` value that is not a block mapping, which load-lock does not edit");
  }
  let lines = gooseRemoveOurs(file, text);

  const extIdx = lines.findIndex((l) => /^extensions:\s*(#.*)?$/.test(l));
  if (extIdx === -1) {
    // no extensions key yet → append one, tagged as ours
    if (lines.length && lines[lines.length - 1] === "") lines.pop(); // normalize trailing newline
    if (lines.length) lines.push(""); // separator blank (ours; removed on uninstall)
    lines.push(`extensions: ${GOOSE_HEADER_TAG}`, ...gooseBlockLines(pkg), "");
  } else {
    lines = gooseRemoveCollidingChild(lines, extIdx);
    lines.splice(extIdx + 1, 0, ...gooseBlockLines(pkg, gooseChildIndent(lines, extIdx)));
  }
  return lines.join("\n");
}

function extensionIn(file: string): Integration[] {
  const lines = (readText(file) ?? "").split("\n");
  const named = gooseNamed(lines)?.named ?? [];
  const unmarked = gooseUnmarked(lines)?.start;
  return lines.flatMap((line, i): Integration[] => {
    if (!named.includes(i) && !/^\s+load-lock:\s*(#.*)?$/.test(line)) return [];
    const owner = isMarked(lines, i) || i === unmarked ? "installer" : "other";
    return [{ kind: "mcp", scope: "user", file, detail: "extensions.load-lock", ...entryOwner(lines, i), owner }];
  });
}

// Official goose docs: macOS/Linux ~/.config/goose/config.yaml
// (Windows: %APPDATA%\Block\goose\config\config.yaml — not supported by load-lock).
const gooseDir = (c: Ctx) => path.join(configHome(c), "goose");

function extensionPart(c: Ctx): Part {
  const file = path.join(gooseDir(c), "config.yaml");
  return {
    configs: [file],
    checkConfigs: () => void gooseRemoveMarked(file, readConfigText(file).split("\n")),
    scan: () => extensionIn(file),
    prepare(pkg) {
      const [text, next] = readForInstall(
        () => {
          const text = readConfigText(file);
          const next = gooseUpsertExtension(file, text, pkg);
          if (next !== text) checkReplaceable(file);
          return [text, next];
        },
        () => ["extensions:", ...gooseBlockLines(pkg)].join("\n"),
      );
      return () => {
        if (next !== text) writeFileAtomic(file, next);
        return [`extensions.load-lock (type: stdio) in ${file}`];
      };
    },
    remove() {
      const text = readConfigText(file);
      const next = gooseRemoveOurs(file, text).join("\n");
      return next === text ? [] : writeWithout(file, next, next.trim() === "", "extensions.load-lock", gooseDir(c));
    },
  };
}

export const goose: HarnessDescriptor = {
  id: "goose",
  provides: ["mcp", "policy"],
  mcpSlot: "extensions.load-lock",
  parts: (c) => [
    extensionPart(c),
    sectionPart({ file: path.join(gooseDir(c), ".goosehints"), scope: "user", root: gooseDir(c), note: NO_WAKEUP_NOTE("Goose") }),
  ],
  installNotes: () => [FALLBACK_TIER("Goose"), "restart goose sessions to pick up the extension"],
};
