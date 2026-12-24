/**
 * Removal of the marked load-lock section that `load-lock install` appends
 * to a harness's instructions file.
 */
import fs from "node:fs";

export const MD_BEGIN = "<!-- load-lock:begin -->";
export const MD_END = "<!-- load-lock:end -->";

export type MdRemoval = "removed" | "absent" | "left";

/**
 * Remove every marked section of `file`, with the newline install puts on
 * each side of it. When a section has no end marker its extent is unknown:
 * the whole file is "left" untouched.
 */
export function removeMdSection(file: string): MdRemoval {
  if (!fs.existsSync(file)) return "absent";
  let rest = fs.readFileSync(file, "utf8");
  let kept = "";
  let begin = rest.indexOf(MD_BEGIN);
  if (begin === -1) return "absent";
  while (begin !== -1) {
    const end = rest.indexOf(MD_END, begin);
    const nextBegin = rest.indexOf(MD_BEGIN, begin + MD_BEGIN.length);
    if (end === -1 || (nextBegin !== -1 && nextBegin < end)) return "left";
    const before = kept + rest.slice(0, begin);
    const after = rest.slice(end + MD_END.length);
    kept = before.replace(/\r?\n$/, "");
    rest = after.replace(/^\r?\n/, "");
    // Text on both sides must not end up joined on one line.
    if (kept !== "" && !kept.endsWith("\n") && /^[^\r\n]/.test(rest)) kept = before;
    begin = rest.indexOf(MD_BEGIN);
  }
  fs.writeFileSync(file, kept + rest);
  return "removed";
}

/** Run the removal and word its outcome; nothing to say when there was no section. */
export function describeMdRemoval(file: string, removed: string): string[] {
  switch (removeMdSection(file)) {
    case "removed":
      return [removed];
    case "left":
      return [`left the load-lock section in ${file}: its end marker (${MD_END}) is missing; remove the section by hand`];
    case "absent":
      return [];
  }
}
