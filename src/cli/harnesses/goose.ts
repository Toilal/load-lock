/**
 * Goose: extensions.load-lock (type: stdio) merged into
 * ~/.config/goose/config.yaml, marked section in the global hints file
 * ~/.config/goose/.goosehints. MCP-fallback tier: no hooks.
 */
import fs from "node:fs";
import path from "node:path";
import { ConfigFileError, checkReplaceable, readConfigText, writeFileAtomic } from "../md-section.js";
import { copyOfEntry, readText } from "./entries.js";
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
 * If our tagged `extensions:` header has no other children, remove it — and the
 * separator blank we own immediately before it, when the header sits at end of
 * file — so an install/uninstall round-trip restores the user's bytes exactly.
 */
function gooseDropChildlessTaggedHeader(lines: string[]): string[] {
  const taggedIdx = lines.findIndex((l) => l === `extensions: ${GOOSE_HEADER_TAG}`);
  if (taggedIdx === -1) return lines;
  let hasChild = false;
  for (let i = taggedIdx + 1; i < lines.length && !/^\S/.test(lines[i]); i++) {
    if (/\S/.test(lines[i]) && !/^\s*#/.test(lines[i])) hasChild = true;
  }
  if (!hasChild) {
    lines.splice(taggedIdx, 1);
    if (
      taggedIdx > 0 &&
      lines[taggedIdx - 1].trim() === "" &&
      lines.slice(taggedIdx).every((l) => l.trim() === "")
    ) {
      lines.splice(taggedIdx - 1, 1);
    }
  }
  return lines;
}

/** Merge/replace the `extensions.load-lock` stdio entry in goose config.yaml text. */
function gooseUpsertExtension(file: string, text: string, pkg: Package): string {
  // NOTE: [ \t]* (not \s*) — \s would span the newline and misread the first
  // block-mapping child as a flow-style value on the header line.
  const flow = /^extensions:[ \t]*[^\s#]/m.exec(text);
  if (flow) {
    throw new ConfigFileError(file, "has an `extensions:` value that is not a block mapping, which load-lock does not edit");
  }
  let lines = gooseRemoveMarked(file, text.split("\n"));
  lines = gooseDropChildlessTaggedHeader(lines);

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

/** Remove our extension from a goose config.yaml text (idempotent, no-op safe). */
function gooseRemoveExtension(file: string, text: string): string {
  let lines = gooseRemoveMarked(file, text.split("\n"));
  lines = gooseDropChildlessTaggedHeader(lines);
  return lines.join("\n");
}

function extensionIn(file: string): Integration[] {
  const lines = (readText(file) ?? "").split("\n");
  const out: Integration[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s+load-lock:\s*(#.*)?$/.test(lines[i])) continue;
    const marked = i > 0 && lines[i - 1].trim() === GOOSE_BEGIN;
    const args = /^\s+args:\s*\[\s*("(?:[^"\\]|\\.)*")/.exec(lines.slice(i + 1, i + 8).find((l) => /^\s+args:/.test(l)) ?? "");
    let runs: { copy: string; stale: boolean } | undefined;
    try {
      const mcp = args ? (JSON.parse(args[1]) as string) : undefined;
      const copy = mcp && copyOfEntry(mcp, "mcp");
      if (copy) runs = { copy, stale: !fs.existsSync(mcp) };
    } catch {
      /* unparseable args — report without a copy */
    }
    out.push({ kind: "mcp", scope: "user", file, detail: "extensions.load-lock", owner: marked ? "installer" : "other", ...runs });
  }
  return out;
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
      const next = gooseRemoveExtension(file, text);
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
