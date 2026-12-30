/**
 * Tells that a command is the same job as one that ran before, from its text and
 * the project it runs in, whatever the op key given to it.
 *
 * The command and what its repository holds are not trusted: nothing of them is
 * run, only `.git` files are read, and they decide of a name only. A command may
 * hold secrets: what is returned has hashes, and names made of the tool, its
 * options, its numbers and a count of files, with "…" for any other value.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ALIASES,
  FILE_OPTIONS,
  hasSubcommands,
  INTERPRETERS,
  isFlag,
  LIGHT_COMMANDS,
  LONG_OPTIONS,
  OUTPUT_FILTERS,
  SHELLS,
  subcommandsOf,
  type Wrapper,
  WRAPPERS,
} from "./command-tools.js";
import { gitRoot, realpathOr, within } from "./paths.js";
import { type Project, projectOf } from "./project.js";
import type { JobIdentity } from "./protocol.js";
import { parseShell, type Pipeline, type SimpleCommand, type Word } from "./shell-words.js";

/**
 * Raised with each change that gives a command other ids: copies of different versions share what is learnt of the
 * jobs, and the costs of two jobs must not be taken for those of one.
 */
export const RECOGNITION_RULES = 1;

const HASH_LENGTH = 16;
const MAX_COMMAND = 64 * 1024;
const MAX_NAME = 120;
const MAX_IGNORED = 20;
/** A longer word is no path. */
const MAX_PATH = 1024;
const MAX_SHELLS = 5;
const MASKED = "…";
const TEMPORARY = "<tmp>";

/** A command as a shell command line, or as the words of an argv. */
export type Command = string | readonly string[];

/** What `command`, run in `cwd`, is recognised as; undefined for an empty one. */
export function recogniseJob(command: Command, cwd: string): JobIdentity | undefined {
  const text = typeof command === "string" ? command : command.join(" ");
  if (!text.trim()) return undefined;
  const pipelines = text.length > MAX_COMMAND ? undefined : typeof command === "string" ? parseShell(command) : [{ commands: [{ words: command.map(asWord), redirections: [] }] }];
  return identify(text, pipelines, cwd);
}

/** The job of `commands`, a pipeline that is part of a command line. */
export function recognisePart(commands: SimpleCommand[], cwd: string): JobIdentity {
  return identify(commands.map(({ words }) => words.map(({ text }) => text).join(" ")).join(" | "), [{ commands }], cwd);
}

function identify(text: string, pipelines: Pipeline[] | undefined, cwd: string): JobIdentity {
  const ignored = new Set<string>();
  const leftOut = new Set<string>();
  const variables: string[] = [];
  const opened = pipelines && openShells(pipelines, leftOut, variables);
  if (opened) for (const part of leftOut) ignored.add(part);
  const from = opened ? enterDirectory(opened, resolve(cwd), ignored, variables) : { dir: resolve(cwd), pipelines: undefined };
  const place = new Place(from.dir, ignored);
  const work = from.pipelines ? describe(from.pipelines, place, ignored, variables) : wholeCommand(text, place);

  const { project, directory } = place;
  const id = (...parts: unknown[]) => hash([RECOGNITION_RULES, project.key, ...parts]);
  const plural = (count: number) => (count === 1 ? "" : "s");
  const files = work.files.length;
  if (files) ignored.add(`the name${plural(files)} of ${files} file${plural(files)}`);
  const distinct = from.pipelines ? [...variables.filter((set) => !SECRET.test(nameOf(set))), ...work.files].map((text) => place.clean(text)).sort() : [];
  return {
    rules: RECOGNITION_RULES,
    project: { id: id("project"), name: safeName(project.name) },
    ...(directory ? { directory } : {}),
    job: { id: id("job", directory, work.key), name: bounded(work.name) },
    ...(distinct.length ? { variant: id("variant", directory, work.key, distinct) } : {}),
    family: { id: id("family", directory, work.family), name: bounded(work.familyName) },
    tool: { id: id("tool", work.tools), name: bounded(work.toolName) },
    ignored: [...ignored].slice(0, MAX_IGNORED).map(bounded),
  };
}

/** The same for a caller whose work goes on without it: what cannot be recognised is not. */
export function jobOf(command: Command | undefined, cwd: string): JobIdentity | undefined {
  try {
    return command === undefined ? undefined : recogniseJob(command, cwd);
  } catch {
    return undefined;
  }
}

interface Work {
  key: unknown;
  name: string;
  family: unknown;
  familyName: string;
  tools: string[];
  toolName: string;
  files: string[];
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, HASH_LENGTH);
const bounded = (text: string) => (text.length > MAX_NAME ? `${text.slice(0, MAX_NAME - 1)}…` : text);
const safeName = (name: string) => name.replace(/[^\p{L}\p{N} ._+@-]/gu, "?");
const asWord = (text: string): Word => ({ text, quoted: true });

function wholeCommand(text: string, place: Place): Work {
  const cleaned = place.clean(text.trim().replace(/\\([\s"'`:,;()<>|&])/g, "$1"));
  const name = `shell command #${hash(cleaned).slice(0, 6)}`;
  return { key: ["whole", cleaned], name, family: ["whole", cleaned], familyName: name, tools: ["shell"], toolName: "shell command", files: [] };
}

// ------------------------------------------------------------------ the shell

/** Puts the commands of `bash -c "…"` in its place, and leaves out what filters the output; undefined when they cannot be parsed. */
function openShells(pipelines: Pipeline[], ignored: Set<string>, variables: string[], depth = 0): Pipeline[] | undefined {
  const opened: Pipeline[] = [];
  for (const { after, commands } of pipelines) {
    const count = withoutFilters(commands).length;
    for (const { words } of commands.slice(count)) ignored.add(`| ${shown(words)}`);
    for (const { redirections } of commands) for (const redirection of redirections) ignored.add(shownRedirection(redirection));
    const script = count === 1 ? shellScript(commands[0].words) : undefined;
    if (script === undefined) {
      opened.push({ after, commands: commands.slice(0, count) });
      continue;
    }
    const parsed = depth < MAX_SHELLS ? parseShell(script) : undefined;
    const inner = parsed && openShells(parsed, ignored, variables, depth + 1);
    if (!inner) return undefined;
    const around = unwrap(commands[0].words);
    for (const wrapper of around.wrappers) ignored.add(wrapper);
    variables.push(...around.variables);
    opened.push({ ...inner[0], after }, ...inner.slice(1));
  }
  return opened;
}

/** Without the commands that only filter the output. */
export function withoutFilters(commands: SimpleCommand[]): SimpleCommand[] {
  let count = commands.length;
  while (count > 1 && isFilter(commands[count - 1])) count--;
  return commands.slice(0, count);
}

export const isFilter = ({ words }: SimpleCommand) => words.length > 0 && OUTPUT_FILTERS.has(programName(words[0].text));

/** The command line that a shell is given as its only argument. */
export function shellScript(given: Word[]): string | undefined {
  const words = unwrap(given).words;
  const name = programName(words[0].text);
  if (!SHELLS.has(name)) return undefined;
  const { flags, values } = INTERPRETERS[name];
  let code = false;
  let at = 1;
  for (; at < words.length && isInterpreterOption(words[at].text); at++) {
    const { text } = words[at];
    if (/^-[a-zA-Z]*c/.test(text)) code = true;
    if (values?.test(text)) at++;
    else if (text.startsWith("--") && !flags?.test(text)) return undefined;
  }
  return code && at === words.length - 1 ? words[at].text : undefined;
}

/** Follows the `cd` that a command starts with. */
function enterDirectory(pipelines: Pipeline[], cwd: string, ignored: Set<string>, variables: string[]): { dir: string; pipelines: Pipeline[] } {
  let dir = cwd;
  let at = 0;
  for (; at < pipelines.length - 1; at++) {
    const { commands } = pipelines[at];
    if (commands.length > 1) break;
    if (isLight(commands[0].words)) continue;
    const entered = directoryEntered(commands[0].words, dir);
    if (entered === undefined) break;
    dir = entered;
    ignored.add(`cd ${MASKED}`);
  }
  for (const { commands } of pipelines.slice(0, at)) if (commands[0].words[0].text !== "cd") leaveOut(commands[0].words, ignored, variables);
  return { dir, pipelines: pipelines.slice(at) };
}

/** Where a `cd` leads from `dir`; undefined for another command, or when only the shell can tell. */
export function directoryEntered([program, target, ...others]: Word[], dir: string): string | undefined {
  if (program.text !== "cd" || !target || others.length || target.expands || /^-|^~[^/]/.test(target.text)) return undefined;
  return resolve(dir, target.quoted ? target.text : fromHome(target.text));
}

const fromHome = (path: string) => path.replace(/^~(?=\/|$)/, () => homedir());

// ------------------------------------------------------------------ the paths

/** Where a command runs. */
export class Place {
  readonly project: Project;
  /** Of the command within its checkout, with "/" between its parts; "" at the root. */
  readonly directory: string;
  private readonly dir: string;
  private readonly roots = new Map<string, boolean>();
  private readonly present = new Map<string, boolean>();

  constructor(dir: string, private readonly ignored: Set<string>) {
    this.dir = dir;
    this.project = projectOf(dir);
    this.directory = slashes(relative(this.project.root, realpathOr(dir)));
  }

  /** `text` with each path of the checkout made relative to the directory of the command, and the temporary ones left out. */
  clean(text: string): string {
    const slash = /~?\//g;
    let cleaned = "";
    let at = 0;
    for (let found = slash.exec(text); found; found = slash.exec(text)) {
      const rest = text.slice(found.index, found.index + MAX_PATH);
      const path = fromHome(rest);
      const { checkout, known } = this.checkoutAt(path);
      const starts = found.index === 0 || PATH_END.test(text[found.index - 1]) || /[=@{[]/.test(text[found.index - 1]);
      if (!checkout && !starts) {
        slash.lastIndex = Math.max(slash.lastIndex, found.index + known);
        continue;
      }
      const expanded = path.length - rest.length;
      const inside = checkout ? Math.max(1, checkout.length - expanded) : 0;
      const end = this.beforeCheckout(rest, inside + 1, inside + rest.slice(inside).search(PATH_END_OR_LAST));
      cleaned += text.slice(at, found.index) + (checkout ? this.insidePath(checkout.directory + path.slice(checkout.length, end + expanded)) : this.outsidePath(rest.slice(0, end)));
      at = found.index + end;
      slash.lastIndex = Math.max(at, found.index + 1);
    }
    return cleaned + text.slice(at);
  }

  isOutside(path: string): boolean {
    return isAbsolute(path) && this.checkoutAt(path).checkout === undefined;
  }

  isTemporary(path: string): boolean {
    return this.isOutside(path) && temporaryDirs().some((dir) => within(path, dir) && path !== dir);
  }

  /** Where the path of a checkout starts in `text` between two indexes, else the last one. */
  private beforeCheckout(text: string, from: number, to: number): number {
    for (let at = text.indexOf("/", from); at !== -1 && at < to; ) {
      const { checkout, known } = this.checkoutAt(text.slice(at));
      if (checkout) return at;
      at = text.indexOf("/", at + Math.max(1, known));
    }
    return to;
  }

  private insidePath(path: string): string {
    this.ignored.add("the path of the checkout");
    return slashes(relative(join(ABOVE, this.directory), join(ABOVE, path))) || ".";
  }

  private outsidePath(written: string): string {
    if (!this.isTemporary(fromHome(written))) return written;
    this.ignored.add("a temporary path");
    return TEMPORARY;
  }

  /**
   * How much of `text` is the path of a checkout of this project, the innermost one, and which directory of it that is.
   * It is read from the directories that exist, as any character may be in their names and anything may follow the path.
   * `known` is the length of what exists.
   */
  private checkoutAt(text: string): { checkout?: { length: number; directory: string }; known: number } {
    let checkout: { length: number; directory: string } | undefined;
    let known = 0;
    for (let from = 0; from >= 0 && from < MAX_PATH; ) {
      const next = text.indexOf("/", from + 1);
      const name = text.slice(from, next === -1 ? undefined : next);
      const before = text.slice(0, from);
      const whole = this.exists(before + name);
      const found = whole ? name : this.shorterName(before, name);
      const directory = found && this.directoryAt(before + found);
      if (directory !== undefined) checkout = { length: before.length + found!.length, directory };
      if (!whole) break;
      known = before.length + name.length;
      from = next;
    }
    return { checkout, known };
  }

  /** The longest start of `name` that exists in `dir` and is followed by what may end a path. */
  private shorterName(dir: string, name: string): string | undefined {
    const ends = [...name.slice(0, MAX_FILE_NAME + 2).matchAll(/[^\p{L}\p{N}\p{M}_.+@~=%-]/gu)].reverse();
    return ends.map(({ index }) => name.slice(0, index)).find((shorter) => shorter.length > 1 && this.exists(dir + shorter));
  }

  private exists(path: string): boolean {
    return memo(this.present, path, () => existsSync(path));
  }

  /** Of a checkout of this project: "" for its root, and for the directory of the command, under the name it was given, its own. */
  private directoryAt(path: string): string | undefined {
    if (path === this.dir) return this.directory;
    if (path === this.project.root) return "";
    const isRoot = this.exists(join(path, ".git")) && memo(this.roots, resolve(path), () => projectOf(path).key === this.project.key);
    return isRoot ? "" : undefined;
  }
}

const PATH_END = /[\s"'`:,;()<>|&]/;
const PATH_END_OR_LAST = /[\s"'`:,;()<>|&]|$/;
const MAX_FILE_NAME = 255;
/** Stands for the directories above a checkout, for a path that leaves it by "..". */
const ABOVE = join(sep, ...Array(32).fill("above"));

function memo<T>(known: Map<string, T>, key: string, get: () => T): T {
  if (!known.has(key)) known.set(key, get());
  return known.get(key)!;
}

const slashes = (path: string) => path.split(sep).join("/");

let temporary: string[] | undefined;
const temporaryDirs = () => (temporary ??= [...new Set([tmpdir(), realpathOr(tmpdir()), "/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp", "/var/folders", "/private/var/folders"])]);

// --------------------------------------------------------------- the commands

function describe(pipelines: Pipeline[], place: Place, ignored: Set<string>, variables: string[]): Work {
  const heavy = pipelines.filter(({ commands }) => commands.length > 1 || !isLight(commands[0].words));
  const kept = heavy.length ? heavy : pipelines;
  for (const pipeline of pipelines) if (!kept.includes(pipeline)) leaveOut(pipeline.commands[0].words, ignored, variables);

  const all: { operator: string; command: DescribedCommand }[] = [];
  for (const { after = ";", commands } of kept) {
    commands.forEach(({ words }, i) => all.push({ operator: i ? "|" : after, command: describeCommand(words, place, ignored) }));
  }
  all[0].operator = "";
  for (const { command } of all) variables.push(...command.variables);
  const joined = (name: (command: DescribedCommand) => string) => all.map(({ operator, command }) => (operator ? ` ${operator} ` : "") + name(command)).join("");
  const tools = new Map(all.map(({ command }) => [command.tool, command.toolName]).sort(([a], [b]) => (a < b ? -1 : 1)) as [string, string][]);
  return {
    key: all.map(({ operator, command }) => [operator, command.tool, command.args, command.files.length]),
    name: joined((command) => command.name),
    family: all.map(({ command }) => [command.tool, command.subcommands]),
    familyName: joined((command) => [command.toolName, ...command.subcommands].join(" ")),
    tools: [...tools.keys()],
    toolName: [...tools.values()].join(" + "),
    files: all.flatMap(({ command }) => command.files),
  };
}

/** It weighs nothing beside a job: a light command, or variables set for what follows. */
export const isLight = (words: Word[]) => LIGHT_COMMANDS.has(words[0].text) || words.every(({ text }) => ASSIGNMENT.test(text));

/** Notes a command that weighs nothing, and the variables that it sets for the others. */
function leaveOut(words: Word[], ignored: Set<string>, variables: string[]): void {
  ignored.add(shown(words));
  if (words[0].text === "export" || ASSIGNMENT.test(words[0].text)) variables.push(...words.map(({ text }) => text).filter((text) => ASSIGNMENT.test(text)));
}

export interface DescribedCommand {
  tool: string;
  toolName: string;
  subcommands: string[];
  /** What tells a job from another of its family, in order, its files left out. */
  args: string[];
  files: string[];
  /** Those of `args` that say what it works on, as the files do: neither options, their values nor subcommands. */
  targets: string[];
  /** Those set for it alone, with their values. */
  variables: string[];
  name: string;
}

export function describeCommand(given: Word[], place: Place, ignored: Set<string>): DescribedCommand {
  const { words, wrappers, variables } = unwrap(given);
  for (const wrapper of wrappers) ignored.add(wrapper);
  const script = scriptIndex(words);
  const program = words[script];
  const { tool, toolName } = toolOf(program, place);

  const args = words.slice(1, script).map(({ text }) => place.clean(text));
  const names = words.slice(1, script).map(({ text }) => shownArg(text));
  const subcommands: string[] = [];
  const counts = countsFiles(words, script, toolName);
  const files: string[] = [];
  const targets: string[] = [];
  let option: string | undefined;
  for (const word of words.slice(script + 1)) {
    const { text } = word;
    if (text === "--") continue;
    if (isOption(text) && !(option && SECRET.test(option))) {
      args.push(place.clean(text));
      names.push(shownArg(text));
      option = text.includes("=") || isFlag(toolName, text) || /^-[A-Za-z][\d$]/.test(text) ? undefined : text;
      continue;
    }
    const says = !option && !word.expands && subcommands.length < subcommandsOf(toolName, subcommands) && /^:?[A-Za-z][\w:.-]{0,39}$/.test(text);
    if (!says && counts && isFile(word) && !(option && FILE_OPTIONS.has(option))) {
      files.push(text.replace(/^\.\/(?=.)/, ""));
    } else {
      args.push(place.clean(text).replace(/^\.\/(?=.)/, "").replace(/(?<=.)\/$/, ""));
      if (says) subcommands.push(text);
      else if (!option || isPathAfterSwitch(option, text)) targets.push(args.at(-1)!);
      names.push(says ? text : shownArg(text, option));
    }
    option = undefined;
  }
  const count = files.length ? [`(${files.length} file${files.length === 1 ? "" : "s"})`] : [];
  return { tool, toolName, subcommands, args, files, targets, variables, name: spaced([toolName, ...names, ...count]) };
}

/** Most options of one letter whose value is a path are known: another one is a switch, followed by what the command works on. */
const isPathAfterSwitch = (option: string, text: string) => /^-[A-Za-z]$/.test(option) && text.includes("/") && !FILE_OPTIONS.has(option);

/** Takes away the variables set and the commands that run the one that matters; `permitted` when one of them takes a permit for it. */
export function unwrap(given: Word[]): { words: Word[]; wrappers: string[]; variables: string[]; permitted: boolean } {
  let words = given;
  const wrappers: string[] = [];
  const variables: string[] = [];
  let permitted = false;
  const leave = (count: number) => {
    wrappers.push(shown(words.slice(0, count)));
    words = words.slice(count);
  };
  for (;;) {
    const set = words.findIndex(({ text }) => !ASSIGNMENT.test(text));
    if (set > 0) {
      variables.push(...words.slice(0, set).map(({ text }) => text));
      leave(set);
    }
    const wrapper = WRAPPERS.find((w) => w.words.every((name, i) => (i ? words[i]?.text === name : programName(words[0].text) === name)));
    const count = wrapper && ownWords(wrapper, words);
    if (!count || count >= words.length) return { words, wrappers, variables, permitted };
    leave(count);
    permitted ||= wrapper.permit === true;
    if (wrapper.versions) words = [{ ...words[0], text: words[0].text.replace(/(?<=.)@[^@/]*$/, "") }, ...words.slice(1)];
  }
}

const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const nameOf = (assignment: string) => assignment.slice(0, assignment.indexOf("="));

/** How many words are the wrapper's; undefined when one of its options is unknown, as the command cannot be told from a value. */
function ownWords(wrapper: Wrapper, words: Word[]): number | undefined {
  let at = wrapper.words.length;
  if (!wrapper.flags && wrapper.needsEnd) return words.findIndex(({ text }) => wrapper.ends?.includes(text)) + 1 || undefined;
  let ended = false;
  for (; !ended && at < words.length && isOption(words[at].text); at++) {
    const { text } = words[at];
    if (wrapper.ends?.includes(text)) ended = true;
    else if (text === "--") break;
    else if (wrapper.values?.includes(text)) at++;
    else if (!wrapper.flags?.test(text) && !wrapper.values?.includes(text.startsWith("--") ? text.replace(/=.*/s, "") : text.slice(0, 2))) return undefined;
  }
  if (wrapper.needsEnd && !ended) return undefined;
  at += wrapper.operands ?? 0;
  return !ended && words[at]?.text === "--" ? at + 1 : at;
}

const isOption = (text: string) => /^-./s.test(text);
/** A name with an extension, or a test in one: `test_a.py::test_one`. */
function isFile({ text, expands }: Word): boolean {
  if (expands || text.length > MAX_PATH || /[\s=]|:\/\//.test(text)) return false;
  const name = text.replace(/::.*$|:\d+(?::\d+)?$/, "").split("/").at(-1)!;
  const dot = name.lastIndexOf(".");
  return dot === 0 ? /^\.[A-Za-z][\w-]*$/.test(name) : dot > 0 && name !== ".." && /^\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(name.slice(dot));
}

/** The name of a program, whatever the directory it is installed in and its version. */
function programName(text: string): string {
  const name = text.replace(/^.*[/\\]/, "").replace(/\.(?:exe|cmd|bat)$/i, "");
  const interpreter = name.replace(/[\d.]+$/, "");
  if (interpreter !== name && Object.hasOwn(INTERPRETERS, interpreter)) return interpreter;
  return Object.hasOwn(ALIASES, name) ? ALIASES[name] : name;
}

/** An option of an interpreter, which a shell may have with a "+". */
const isInterpreterOption = (text: string) => /^[-+]./s.test(text);

/** The word that says what is run: the script of an interpreter, else the program. */
function scriptIndex(words: Word[]): number {
  const name = programName(words[0].text);
  if (!Object.hasOwn(INTERPRETERS, name)) return 0;
  const { code, values, flags, words: before } = INTERPRETERS[name];
  let unknown = false;
  for (let at = 1; at < words.length; at++) {
    const { text } = words[at];
    if (code.test(text) || (isOption(text) && SECRET.test(text))) return 0;
    if (values?.test(text)) at++;
    else if (isInterpreterOption(text)) unknown = text.startsWith("--") && !text.includes("=") && !flags?.test(text);
    else if (at === 1 && before?.test(text)) continue;
    else return isFile(words[at]) || hasSubcommands(text) || (!unknown && /^[^\s]*\/[^\s]*$/.test(text)) ? at : 0;
  }
  return 0;
}

/** Whether the files given to a command are those that it works on: without its script found, one of them may be what it runs. */
function countsFiles(words: Word[], script: number, tool: string): boolean {
  if (script === 0 && Object.hasOwn(INTERPRETERS, tool)) return words.some(({ text }) => text === "--test");
  return !["go", "deno"].includes(tool) || words[1]?.text !== "run";
}

/** A program that is installed goes by its name, one of the project by its path too. */
function toolOf({ text }: Word, place: Place): { tool: string; toolName: string } {
  const name = programName(text);
  const toolName = /^[\w.+@-]{1,60}$/.test(name) && !ASSIGNMENT.test(text) ? name : MASKED;
  const path = fromHome(text);
  const installed = place.isOutside(path) ? /\/s?bin\/[^/]*$/ : /(?:^|\/)(?:\.bin|(?:\.?venv|env|node_modules|vendor|\.tox\/[^/]+)\/bin|\.?venv\/Scripts)\/[^/]*$/;
  if (!text.includes("/") || installed.test(path) || Object.values(ALIASES).includes(name)) return { tool: name, toolName };
  return { tool: place.isTemporary(path) ? `${TEMPORARY}/${name}` : place.clean(text).replace(/^(?:\.\/)+/, ""), toolName };
}

// ---------------------------------------------------------------- what is shown

const SECRET = /pass|secret|token|key|auth|cred|pin$/i;
const NUMBER = /^\d{1,6}(?:\.\d{1,3})?(?:ms|[smhdkgKMG%]|[KMG]i?B)?$/;

const shownValue = (text: string) => (NUMBER.test(text) ? text : MASKED);

/** A word of a command as it can be shown: an option, with its value when that is a number, or a number. */
function shownArg(text: string, option = ""): string {
  if (SECRET.test(option)) return MASKED;
  if (!isOption(text)) return shownValue(text);
  const [, name, value] = /^(--?[A-Za-z][\w.-]{0,40})(?:=(.*))?$/s.exec(text) ?? [];
  if (name && (name.startsWith("--") || LONG_OPTIONS.has(name))) {
    return value === undefined ? name : `${name}=${SECRET.test(name) ? MASKED : shownValue(value)}`;
  }
  return /^-(?:([A-Za-z])\1*|[A-Za-z]?\d{1,6})$/.test(text) ? text : `${/^-[A-Za-z]/.exec(text)?.[0] ?? ""}${MASKED}`;
}

/** What was left out of a command: its program, then its options. */
function shown(words: Word[]): string {
  const wrapper = WRAPPERS.find((w) => w.words.every((name, i) => words[i]?.text === name));
  const program = words.findIndex(({ text }) => !ASSIGNMENT.test(text));
  const setsVariables = program < 0 || ["env", "export"].includes(words[program].text);
  let option: string | undefined;
  return bounded(
    spaced(
      words.map(({ text }, i) => {
        if (ASSIGNMENT.test(text) && (setsVariables || i < program)) return `${nameOf(text)}=${MASKED}`;
        if (i < (wrapper?.words.length ?? 0)) return text;
        const before = option;
        option = isOption(text) && !text.includes("=") ? text : undefined;
        const name = programName(text);
        return i === 0 && (OUTPUT_FILTERS.has(name) || LIGHT_COMMANDS.has(name) || name === "python") ? name : shownArg(text, before);
      }),
    ),
  );
}

const shownRedirection = (redirection: string) => (/^[&\d]*>+(?:&\d|\/dev\/null)$/.test(redirection) ? redirection : `${/^[&\d]*[<>&|]+/.exec(redirection)?.[0] ?? ""} ${MASKED}`);

/** On one line, consecutive masked values shown once. */
const spaced = (parts: string[]) => parts.filter((part, i) => part !== MASKED || parts[i - 1] !== MASKED).join(" ");
