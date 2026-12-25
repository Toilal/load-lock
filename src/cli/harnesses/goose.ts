/**
 * Goose: extensions.load-lock (type: stdio) merged into
 * ~/.config/goose/config.yaml, marked section in the global hints file
 * ~/.config/goose/.goosehints. MCP-fallback tier: no hooks.
 */
import path from "node:path";
import { ConfigFileError, UneditableConfigError, checkReplaceable, readConfigText, writeFileAtomic } from "../md-section.js";
import { mcpEntry, readText, type EntryOwner } from "./entries.js";
import type { Package } from "./package.js";
import { FALLBACK_TIER, NO_WAKEUP_NOTE, readForInstall, sectionPart, writeWithout } from "./parts.js";
import { configHome, type Ctx, type HarnessDescriptor, type Integration, type Part } from "./types.js";
import { QUOTED, flowListOf, marksIn, outlineOf, scalarOf, type YamlNode, type YamlOutline } from "./yaml-lines.js";

// goose config.yaml is YAML. Rather than a full parser (a new dependency, and
// a formatting-destroying one), we do a careful line-oriented block-mapping
// merge for the one key we touch (`extensions`), and refuse a file with a line
// we do not understand around it (flow style, quotes never closed) instead of
// guessing.
const GOOSE_BEGIN = "# load-lock:begin (managed by `load-lock install`)";
const GOOSE_END = "# load-lock:end";
const GOOSE_HEADER = "extensions: # load-lock-created (managed by `load-lock install`)";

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

const FIELD = /^(["']?)([\w-]+)\1[ \t]*:(?:[ \t]+(.*))?$/;

/** End of the entry whose name is on line `start`: past its last line, the comments below it that are indented as a part of it included. */
function gooseEntryEnd(lines: string[], start: number): number {
  const { inside } = outlineOf(lines);
  const indent = indentOf(lines[start]);
  let end = start + 1;
  let outside = false;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === "") continue;
    const deeper = inside.has(i) || indentOf(lines[i]) > indent;
    if (isContent(lines[i])) {
      if (!deeper) break;
      outside = false;
    }
    outside ||= !deeper;
    if (!outside) end = i + 1;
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
  let certain = !body.some((l) => /^ *\t/.test(l) || marksIn(l.replace(QUOTED, '""'), "&").length);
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

type Span = [start: number, end: number];

interface GooseExtensions {
  outline: YamlOutline;
  headers: YamlNode[];
  /** What is right under the `extensions` keys. */
  children: YamlNode[];
  /** The children named `load-lock`. */
  named: YamlNode[];
}

function gooseExtensions(lines: string[]): GooseExtensions {
  const outline = outlineOf(lines);
  const headers: YamlNode[] = [];
  const children: YamlNode[] = [];
  let first: YamlNode | undefined;
  let within = false;
  for (const node of outline.nodes) {
    if (node.indent === 0 && !/^-(\s|$)/.test(node.text)) {
      within = node.key?.name === "extensions";
      first = undefined;
      if (within) headers.push(node);
    } else if (within) {
      first ??= node;
      if (node.indent <= first.indent) children.push(node);
    }
  }
  return { outline, headers, children, named: children.filter((n) => n.key?.name === "load-lock") };
}

/** Our entry without its markers, as a tool that writes the YAML again leaves it. */
function gooseUnmarked(lines: string[]): { header: number; span: Span } | undefined {
  const { outline, headers, named } = gooseExtensions(lines);
  const [entry, ...others] = named.filter((n) => !isMarked(lines, n.line));
  if (outline.unclosed !== undefined || headers.length !== 1 || headers[0].key?.value !== "" || !entry || others.length) return undefined;
  if (!gooseCommand(lines, entry.line).certain || entryOwner(lines, entry.line).owner !== "installer") return undefined;
  return { header: headers[0].line, span: [entry.line, gooseEntryEnd(lines, entry.line)] };
}

/** Our marked child block(s); throws a ConfigFileError when a marker is unpaired, or a pair holds more than our child: what is ours is unknown. */
function gooseMarked(file: string, lines: string[]): Span[] {
  const damaged = (what: string) => new ConfigFileError(file, `has a damaged load-lock block, to restore or remove by hand (${what})`);
  const unterminated = (begin: number) => damaged(`the begin marker on line ${begin + 1} has no end marker, "${GOOSE_END}", after it`);
  const { inside, unclosed } = outlineOf(lines);
  const spans: Span[] = [];
  let begin = -1;
  for (const [i, line] of lines.entries()) {
    if (unclosed === undefined && inside.has(i)) continue;
    const content = line.trim();
    if (content === GOOSE_BEGIN) {
      if (begin !== -1) throw unterminated(begin);
      begin = i;
    } else if (content === GOOSE_END) {
      if (begin === -1) throw damaged(`the end marker on line ${i + 1} has no begin marker, "${GOOSE_BEGIN}", before it`);
      const foreign = gooseForeignLine(lines.slice(begin + 1, i));
      if (foreign !== -1) throw damaged(`line ${begin + 2 + foreign}, between its markers, is not part of it`);
      spans.push([begin, i + 1]);
      begin = -1;
    }
  }
  if (begin !== -1) throw unterminated(begin);
  return spans;
}

const isIn = (spans: Span[], line: number) => spans.some(([start, end]) => line >= start && line < end);

/** The lines with `spans` emptied: the others keep their numbers. */
const blanked = (lines: string[], spans: Span[]) => lines.map((l, i) => (isIn(spans, i) ? "" : l));

/** The lines without `spans`; throws a ConfigFileError when one of them defines an anchor that the rest uses. */
function gooseCut(file: string, lines: string[], spans: Span[]): string[] {
  const anchors = new Map(lines.flatMap((l, i) => (isIn(spans, i) ? marksIn(l, "&").map((name): [string, number] => [name, i]) : [])));
  for (const [i, line] of lines.entries()) {
    const used = isIn(spans, i) ? undefined : marksIn(line, "*").find((name) => anchors.has(name));
    if (used !== undefined) {
      throw new UneditableConfigError(file, `has an alias, *${used} on line ${i + 1}, of an anchor on line ${anchors.get(used)! + 1} that is in the load-lock extension`);
    }
  }
  return lines.filter((_, i) => !isIn(spans, i));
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
  const { nodes, kept } = outlineOf(lines);
  // The end of a document (`...`) is invalid with no document before it.
  if (/^\.\.\.(\s|$)/.test(nodes.find((n) => n.line !== idx)?.text ?? "")) return lines;
  lines.splice(idx, 1);
  if (idx > 0 && lines[idx - 1].trim() === "" && !kept.has(idx - 1) && lines.slice(idx).every((l) => l.trim() === "")) lines.splice(idx - 1, 1);
  return lines;
}

/** Remove our entry, marked or not, and the header that lost its comments with it, when that leaves it empty. */
function gooseRemoveEntry(file: string, text: string): string[] {
  const lines = text.split("\n");
  const spans = gooseMarked(file, lines);
  const unmarked = gooseUnmarked(blanked(lines, spans));
  if (unmarked) spans.push(unmarked.span);
  const rest = gooseCut(file, lines, spans);
  if (unmarked) {
    const header = unmarked.header - lines.filter((_, i) => i < unmarked.header && isIn(spans, i)).length;
    const next = rest.slice(header + 1).find((l) => l.trim() !== "");
    if (rest[header].trim() === "extensions:" && (next === undefined || isContent(next))) return gooseDropChildlessHeader(rest, header);
  }
  return rest;
}

/** Remove our entry, and the header tagged as ours when that leaves it empty. */
function gooseRemoveOurs(file: string, text: string): string[] {
  const rest = gooseRemoveEntry(file, text);
  const outline = outlineOf(rest);
  if (rest.some((l) => /^\s+(["']?)load-lock\1\s*:/.test(l))) checkGooseQuotes(file, outline);
  const { inside } = outline;
  const tagged = rest.flatMap((l, i) => (l.trim() === GOOSE_HEADER && !inside.has(i) ? [i] : []));
  return tagged.reverse().reduce(gooseDropChildlessHeader, rest);
}

function checkGooseQuotes(file: string, { unclosed }: YamlOutline): void {
  if (unclosed !== undefined) throw new ConfigFileError(file, `has a quote or bracket that is never closed, or closed too early, on line ${unclosed + 1}`);
}

/** Throws a ConfigFileError when a line at the top level, or right under `extensions`, is not one an edit can be made around. */
function checkGooseLayout(file: string, lines: string[]): void {
  const refused = (line: number, what: string, Refusal = UneditableConfigError) => new Refusal(file, `has ${what} on line ${line + 1}`);
  const { outline, headers, children } = gooseExtensions(lines);
  checkGooseQuotes(file, outline);
  const loneReturn = lines.findIndex((l) => /\r(?!$)/.test(l));
  if (loneReturn !== -1) throw refused(loneReturn, "a carriage return that does not end the line");

  let started = false;
  let keyed = false;
  for (const { line, indent, text, key } of outline.nodes) {
    if (indent > 0 && keyed) continue;
    const known = indent === 0 && (key ? key.name !== undefined : keyed ? /^-(\s|$)/.test(text) : /^%/.test(text) || (!started && /^---\s*(#.*)?$/.test(text)));
    if (!known) throw refused(line, "something else than a `key:` of a block mapping");
    keyed ||= key !== undefined;
    started ||= !text.startsWith("%");
  }

  if (headers.length > 1) throw refused(headers[1].line, "a second `extensions` key", ConfigFileError);
  const [header] = headers;
  if (!header) {
    const merge = outline.nodes.find((n) => n.indent === 0 && n.key?.name === "<<");
    if (merge) throw refused(merge.line, "a merge key, which may bring `extensions`,");
    return;
  }
  if (header.key?.value !== "") throw refused(header.line, "an `extensions` value that is not a block mapping");
  for (const { line, indent, text, key } of children) {
    if (key?.name === undefined || indent !== children[0].indent || /^ *\t/.test(text)) {
      throw refused(line, "something else than the name of an extension");
    }
  }
}

/** The entry of the user's that install replaces; throws a ConfigFileError when it is not a plain `load-lock:` with its keys below, or not the only one. */
function gooseColliding(file: string, lines: string[]): Span | undefined {
  const { named } = gooseExtensions(lines);
  const [entry, second] = named;
  if (second) throw new ConfigFileError(file, `has a second \`load-lock\` extension on line ${second.line + 1}`);
  if (entry && (entry.key?.raw !== "load-lock" || entry.key.value !== "")) {
    throw new UneditableConfigError(file, `has a \`load-lock\` extension on line ${entry.line + 1} that load-lock cannot replace (in flow style, quoted or under an anchor)`);
  }
  return entry && [entry.line, gooseEntryEnd(lines, entry.line)];
}

/** Throws a ConfigFileError when install would not edit this text. */
function checkGooseText(file: string, text: string): void {
  const lines = text.split("\n");
  const spans = gooseMarked(file, lines);
  checkGooseLayout(file, blanked(lines, spans));
  const unmarked = gooseUnmarked(blanked(lines, spans));
  if (unmarked) spans.push(unmarked.span);
  const colliding = gooseColliding(file, blanked(lines, spans));
  gooseCut(file, lines, colliding ? [...spans, colliding] : spans);
}

/** Merge/replace the `extensions.load-lock` stdio entry in goose config.yaml text. */
function gooseUpsertExtension(file: string, text: string, pkg: Package): string {
  checkGooseText(file, text);
  const eol = /^[^\n]*\r\n/.test(text) ? "\r" : "";
  const block = (indent?: string) => gooseBlockLines(pkg, indent).map((l) => l + eol);
  let lines = gooseRemoveEntry(file, text);
  const colliding = gooseColliding(file, lines);
  if (colliding) lines = gooseCut(file, lines, [colliding]);

  const { headers, children } = gooseExtensions(lines);
  if (headers.length) {
    lines.splice(headers[0].line + 1, 0, ...block(children[0] && " ".repeat(children[0].indent)));
    return lines.join("\n");
  }
  // no extensions key yet → append one, tagged as ours
  const last = lines.pop() ?? "";
  if (last !== "") lines.push(last.endsWith(eol) ? last : last + eol); // normalize trailing newline
  if (lines.length && !outlineOf(lines).kept.has(lines.length - 1)) lines.push(eol); // separator blank (ours; removed on uninstall)
  lines.push(GOOSE_HEADER + eol, ...block(), "");
  return lines.join("\n");
}

function extensionIn(file: string): Integration[] {
  const lines = (readText(file) ?? "").split("\n");
  const unmarked = gooseUnmarked(lines)?.span[0];
  return gooseExtensions(lines).named.map(({ line }): Integration => {
    const owner = isMarked(lines, line) || line === unmarked ? "installer" : "other";
    return { kind: "mcp", scope: "user", file, detail: "extensions.load-lock", ...entryOwner(lines, line), owner };
  });
}

// Official goose docs: macOS/Linux ~/.config/goose/config.yaml
// (Windows: %APPDATA%\Block\goose\config\config.yaml — not supported by load-lock).
const gooseDir = (c: Ctx) => path.join(configHome(c), "goose");

function extensionPart(c: Ctx): Part {
  const file = path.join(gooseDir(c), "config.yaml");
  return {
    configs: [file],
    checkConfigs: () => checkGooseText(file, readConfigText(file)),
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
