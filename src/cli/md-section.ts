/**
 * Removal of the marked load-lock section that `load-lock install` appends
 * to a harness's instructions file.
 */
import fs from "node:fs";

const MD_BEGIN = "<!-- load-lock:begin -->";
const MD_END = "<!-- load-lock:end -->";

export type MdRemoval = { outcome: "removed" | "absent" } | { outcome: "left"; line: number };

interface MdSections {
  /** [start, end) of each complete section, its last newline included. */
  spans: [start: number, end: number][];
  /** Line number of a begin marker with no end marker after it. */
  unterminated?: number;
}

/** A marker counts only alone on its line: the user's prose may quote one. */
function findMdSections(text: string): MdSections {
  const spans: MdSections["spans"] = [];
  let begin = -1;
  let beginLine = 0;
  let offset = 0;
  let lineNo = 0;
  for (const line of text.split(/(?<=\n)/)) {
    lineNo++;
    const content = line.replace(/[ \t]*\r?\n?$/, "");
    if (content === MD_BEGIN) {
      if (begin !== -1) return { spans, unterminated: beginLine };
      begin = offset;
      beginLine = lineNo;
    } else if (content === MD_END && begin !== -1) {
      spans.push([begin, offset + line.length]);
      begin = -1;
    }
    offset += line.length;
  }
  return begin === -1 ? { spans } : { spans, unterminated: beginLine };
}

/** Whether `text` holds a load-lock section, complete or not. */
export function hasMdSection(text: string): boolean {
  const { spans, unterminated } = findMdSections(text);
  return unterminated !== undefined || spans.length > 0;
}

/**
 * Remove every marked section of `file`, with the newline install puts on
 * each side of it. When a section has no end marker its extent is unknown:
 * the whole file is "left" untouched, and `line` is that of its begin marker.
 */
export function removeMdSection(file: string): MdRemoval {
  if (!fs.existsSync(file)) return { outcome: "absent" };
  // latin1 maps each byte to one character, so any encoding is written back as it was.
  const text = fs.readFileSync(file, "latin1");
  const { spans, unterminated } = findMdSections(text);
  if (unterminated !== undefined) return { outcome: "left", line: unterminated };
  if (spans.length === 0) return { outcome: "absent" };
  let kept = "";
  let from = 0;
  for (const [start, end] of spans) {
    const before = kept + text.slice(from, start);
    kept = before.replace(/\r?\n$/, "");
    // Text on both sides must not end up joined on one line.
    if (kept !== "" && !kept.endsWith("\n") && /[^\r\n]/.test(text.charAt(end))) kept = before;
    from = end;
  }
  fs.writeFileSync(file, kept + text.slice(from), "latin1");
  return { outcome: "removed" };
}

/** Run the removal and word its outcome; nothing to say when there was no section. */
export function describeMdRemoval(file: string, removed: string): string[] {
  const removal = removeMdSection(file);
  switch (removal.outcome) {
    case "removed":
      return [removed];
    case "left":
      return [
        `left the load-lock section in ${file} (file unchanged): the begin marker on line ${removal.line} has no end marker ` +
          `(${MD_END}) after it; remove the section by hand, or restore the marker and run this again`,
      ];
    case "absent":
      return [];
  }
}
