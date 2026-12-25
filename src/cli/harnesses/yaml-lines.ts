/**
 * The layout of a YAML text, line by line: enough to edit a block mapping in
 * place, comments kept, and to tell the lines that such an edit cannot trust.
 */

const STRING = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'`;
const PLAIN_START = "[^\\s\\[\\]{},&*!|>%@`\"'#?:-]";
const PLAIN_REST = String.raw`(?:[^:#]|:(?=\S)|(?<=\S)#)*?`;
const COMMENT = String.raw`[ \t]*(?:[ \t]#.*)?`;
const SCALAR = new RegExp(String.raw`^(${STRING}|${PLAIN_START}${PLAIN_REST})${COMMENT}$`);
const FLOW_ITEM = String.raw`(?:${STRING}|${PLAIN_START}(?:[^:#,\[\]{}]|:(?=[^\s,\[\]{}])|(?<=\S)#)*)`;
const FLOW_LIST = new RegExp(String.raw`^\[[ \t]*(${FLOW_ITEM}(?:,[ \t]*${FLOW_ITEM})*)[ \t]*,?[ \t]*\]${COMMENT}$`);
const KEY = new RegExp(String.raw`^(${STRING}|(?:${PLAIN_START}|[-?:](?=\S))${PLAIN_REST})[ \t]*:(?:[ \t]+(.*))?$`);
const QUOTED = new RegExp(STRING, "g");

/** A YAML string on one line; undefined when it is anything else. */
export function scalarOf(text: string): string | undefined {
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

export function flowListOf(text: string): (string | undefined)[] | undefined {
  const items = FLOW_LIST.exec(text)?.[1].match(new RegExp(FLOW_ITEM, "g"));
  return items?.map((item) => scalarOf(item.trim()));
}

/** The names a line gives with `&` (anchors) or uses with `*` (aliases). */
export function marksIn(line: string, sign: "&" | "*"): string[] {
  const bare = line.replace(QUOTED, '""').replace(/(^|\s)#.*/, "");
  return [...bare.matchAll(new RegExp(String.raw`(?:^|[\s,[{])[${sign}]([^\s,\[\]{}]+)`, "g"))].map((m) => m[1]);
}

export interface YamlNode {
  line: number;
  indent: number;
  text: string;
  /** Set when the line starts with `key:`; `name` is undefined for a quoted key that is not read. */
  key?: { raw: string; name: string | undefined; value: string };
}

export interface YamlOutline {
  /** The lines that start something: neither blank, a comment nor the rest of a value. */
  nodes: YamlNode[];
  /** The lines that go on with a string or a flow collection begun above. */
  inside: Set<number>;
  /** Those of a block scalar that keeps the blank lines at its end (`|+`). */
  kept: Set<number>;
  /** The line of a quote or bracket that is never closed. */
  unclosed?: number;
}

/** Follows a quoted string or a flow collection to its end; returns true once there. */
function flowReader(): (text: string) => boolean {
  let depth = 0;
  let quote = "";
  let previous = "";
  return (text) => {
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (quote === '"' && c === "\\") i++;
        else if (c === quote && quote === "'" && text[i + 1] === "'") i++;
        else if (c === quote) quote = "";
      } else if (/\s/.test(c)) {
        continue;
      } else if (c === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
        return false;
      } else if (/["'&!]/.test(c) && /^[[{,:]?$/.test(previous)) {
        if (c === '"' || c === "'") {
          quote = c;
          previous = c;
        } else {
          while (i + 1 < text.length && /[^\s,[\]{}]/.test(text[i + 1])) i++;
        }
        continue;
      } else {
        if (c === "[" || c === "{") depth++;
        if (c === "]" || c === "}") depth--;
        previous = c;
      }
      if (!quote && depth <= 0) return true;
    }
    return false;
  };
}

const PROPERTIES = /^(?:[&!][^ \t]*(?:[ \t]+|$))+/;

export function outlineOf(lines: string[]): YamlOutline {
  const nodes: YamlNode[] = [];
  const inside = new Set<number>();
  const kept = new Set<number>();
  let flow: { read: (text: string) => boolean; line: number } | undefined;
  /** The column that the rest of a value must be past. */
  let block: { column: number; keeps: boolean } | undefined;
  let plain: number | undefined;
  for (const [line, raw] of lines.entries()) {
    const text = (line === 0 ? raw.replace(/^\uFEFF/, "") : raw).replace(/\r$/, "");
    const indent = text.search(/[^ \t]/);
    if (flow) {
      inside.add(line);
      if (flow.read(text)) flow = undefined;
      continue;
    }
    if (block !== undefined) {
      if (indent === -1 || indent > block.column) {
        inside.add(line);
        if (block.keeps) kept.add(line);
        continue;
      }
      block = undefined;
    }
    if (indent === -1) continue;
    if (text[indent] === "#") {
      plain = undefined;
      continue;
    }
    if (plain !== undefined && indent > plain) {
      inside.add(line);
      if (/\s#/.test(text.slice(indent))) plain = undefined;
      continue;
    }
    plain = undefined;

    const node: YamlNode = { line, indent, text };
    nodes.push(node);
    if (/^(?:---|\.\.\.)(?:\s|$)|^%/.test(text)) continue;
    let column = indent;
    let parent = indent - 1;
    for (let m; (m = /^[-?:](?:[ \t]+|$)/.exec(text.slice(column))); column += m[0].length) parent = column;
    const properties = PROPERTIES.exec(text.slice(column))?.[0].length ?? 0;
    let value = text.slice(column + properties);
    const key = KEY.exec(value);
    if (key) {
      parent = column;
      value = (key[2] ?? "").replace(/^#.*/, "");
      const name = /^["']/.test(key[1]) ? scalarOf(key[1]) : key[1];
      if (column + properties === indent) node.key = { raw: key[1], name, value };
      value = value.replace(PROPERTIES, "");
    }
    if (/^[|>][-+\d]*[ \t]*(?:#.*)?$/.test(value)) {
      block = { column: parent, keeps: /^.\d?\+/.test(value) };
    } else if (/^["'[{]/.test(value)) {
      const read = flowReader();
      if (!read(value)) flow = { read, line };
    } else if (value !== "" && !/^#|\s#/.test(value)) {
      plain = parent;
    }
  }
  return { nodes, inside, kept, unclosed: flow?.line };
}
