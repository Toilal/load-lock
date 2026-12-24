/**
 * Edits of the files a harness owns: reading its config without mistaking a
 * broken file for a missing one, writing any of its files atomically, and the
 * marked load-lock section of its instructions file.
 */
import fs from "node:fs";
import path from "node:path";

/** A config file whose content cannot be used, and so must not be rewritten. */
export class ConfigFileError extends Error {
  constructor(
    readonly file: string,
    readonly reason: string,
    advice = "",
  ) {
    super(`${file} ${reason}; the file was left unchanged${advice}`);
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function isSymlink(file: string): boolean {
  return fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/** Bytes of a file, none when it does not exist; throws a ConfigFileError when it cannot be read. */
export function readBytes(file: string): Buffer {
  try {
    return fs.readFileSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return Buffer.alloc(0);
    throw new ConfigFileError(file, `cannot be read (${errorText(e)})`);
  }
}

/** Text of a config file, "" when it does not exist; throws a ConfigFileError when it cannot be read. */
export function readConfigText(file: string): string {
  const bytes = readBytes(file);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ConfigFileError(file, "is not valid UTF-8");
  }
}

/** A JSON config, undefined when the file is absent or empty; throws a ConfigFileError on anything but an object. */
export function readJsonConfig(file: string): Record<string, any> | undefined {
  const text = readConfigText(file);
  if (text.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    // V8 quotes the text around the error, which may hold a secret.
    const error = errorText(e).replace(/, (\.\.\.)?"[^]*"(\.\.\.)? is not valid JSON$/, "");
    throw new ConfigFileError(file, `is not valid JSON (${error})`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigFileError(file, "is not a JSON object");
  }
  return parsed;
}

/** The file a write must land on: symlinks followed, up to a target that may not exist yet. */
function writeTarget(file: string): string {
  let target = path.resolve(file);
  for (let hops = 0; hops < 40; hops++) {
    try {
      return fs.realpathSync(target);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new ConfigFileError(file, `cannot be written (${errorText(e)})`);
    }
    let link: string;
    try {
      link = fs.readlinkSync(target);
    } catch {
      return target;
    }
    target = path.resolve(fs.realpathSync(path.dirname(target)), link);
  }
  throw new ConfigFileError(file, "cannot be written (too many symbolic links)");
}

/** Is this file mounted on its own (a container's bind mount)? Only Linux can tell. */
function isMountPoint(file: string): boolean {
  let mounts: string;
  try {
    mounts = fs.readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return false;
  }
  const unescape = (p: string) => p.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
  return mounts.split("\n").some((l) => unescape(l.split(" ")[4] ?? "") === file);
}

/**
 * Throws a ConfigFileError when `writeFileAtomic(file)` is bound to fail: the
 * file is read-only, is a mount point, or its directory cannot be written or created.
 */
export function checkReplaceable(file: string): void {
  const target = writeTarget(file);
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  let dir = path.dirname(target);
  while (!fs.existsSync(dir) && !isSymlink(dir)) dir = path.dirname(dir);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new ConfigFileError(file, `cannot be written (${dir} is not a directory)`);
  try {
    if (stat) fs.accessSync(target, fs.constants.W_OK);
  } catch {
    throw new ConfigFileError(file, "is read-only");
  }
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    throw new ConfigFileError(file, `cannot be replaced (${dir} is not writable)`);
  }
  if (stat && isMountPoint(target)) throw new ConfigFileError(file, "cannot be replaced (it is a mount point)");
}

/** Write through a temp file and a rename, keeping the file's symlink, mode and, as root, owner. */
export function writeFileAtomic(file: string, data: string | Uint8Array): void {
  checkReplaceable(file);
  const target = writeTarget(file);
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  const mode = stat?.mode;
  const tmp = `${target}.tmp-ll-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, data, { flag: "wx", mode: mode === undefined ? 0o666 : mode & 0o777 });
    if (stat && process.getuid?.() === 0) fs.chownSync(tmp, stat.uid, stat.gid);
    if (mode !== undefined) fs.chmodSync(tmp, mode & 0o7777);
    fs.renameSync(tmp, target);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* the write's own error matters more */
    }
    throw new ConfigFileError(file, `cannot be replaced (${errorText(e)})`);
  }
}

/** Delete a file or directory; throws a ConfigFileError when it cannot be. */
export function removePath(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (e) {
    throw new ConfigFileError(target, `cannot be removed (${errorText(e)})`);
  }
}

const toJson = (data: unknown) => JSON.stringify(data, null, 2) + "\n";

export function writeJsonConfig(file: string, data: unknown): void {
  writeFileAtomic(file, toJson(data));
}

/** `dropEmptiedConfig` for a JSON config, `rest` being what is left of it. */
export function dropEmptiedJson(file: string, rest: unknown): boolean {
  return dropEmptiedConfig(file, toJson(rest));
}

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

/** Throws a ConfigFileError when `mdSection(file)` cannot read the file, or cannot write a section it lacks. */
export function checkMdSection(file: string): void {
  if (!hasMdSection(readBytes(file).toString("latin1"))) checkReplaceable(file);
}

/**
 * Append a marked section to a markdown file once. Exactly one newline
 * separates the user's existing bytes from it, so a removeMdSection
 * round-trip restores the original bytes exactly.
 */
export function mdSection(file: string, section: string): boolean {
  const existing = readBytes(file);
  if (hasMdSection(existing.toString("latin1"))) return false;
  writeFileAtomic(file, existing.length === 0 ? section : Buffer.concat([existing, Buffer.from("\n" + section)]));
  return true;
}

/** Throws a ConfigFileError when `removeMdSection(file)` cannot read the file, or cannot rewrite it without its section. */
export function checkMdRemoval(file: string): void {
  const { spans, unterminated } = findMdSections(readBytes(file).toString("latin1"));
  if (unterminated === undefined && spans.length > 0) checkReplaceable(file);
}

/**
 * Remove every marked section of `file`, with the newline install puts on
 * each side of it. When a section has no end marker its extent is unknown:
 * the whole file is "left" untouched, and `line` is that of its begin marker.
 */
export function removeMdSection(file: string): MdRemoval {
  // latin1 maps each byte to one character, so any encoding is written back as it was.
  const text = readBytes(file).toString("latin1");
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
  writeFileAtomic(file, Buffer.from(kept + text.slice(from), "latin1"));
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

/**
 * Drop a config that holds nothing but what is left of our own shape. A
 * symlink is the user's: it stays, and `rest` is written through it. Returns
 * whether the file is gone.
 */
export function dropEmptiedConfig(file: string, rest: string): boolean {
  if (isSymlink(file)) {
    writeFileAtomic(file, rest);
    return false;
  }
  removePath(file);
  return true;
}
