/**
 * Takes apart a command line that an agent is about to run, to tell which of its
 * parts is a job that a repository declares or that is known from its runs. As
 * for the recognition of a job, nothing of it is run, and it is not trusted.
 */
import { isAbsolute, resolve } from "node:path";
import { subcommandsOf } from "./command-tools.js";
import { type DeclaredCommand, declaredCommands } from "./heavy-commands.js";
import { realpathOr } from "./paths.js";
import type { JobIdentity } from "./protocol.js";
import {
  directoryEntered,
  fromHome,
  goesByName,
  isFile,
  isFilter,
  isLight,
  jobOf,
  Place,
  programName,
  recognisePart,
  scriptIndex,
  shellScript,
  unwrap,
  withoutFilters,
} from "./recognise.js";
import { parseShell, type Pipeline, type SimpleCommand, type Word } from "./shell-words.js";

const MAX_LINE = 64 * 1024;
const MAX_PARTS = 30;
const MAX_SHELLS = 5;

/** A command, or a pipeline of several, and where it runs. */
export interface Part {
  commands: SimpleCommand[];
  dir: string;
  /** What the line exported before it, as `NAME=value`. */
  exported: string[];
}

export interface CommandLine {
  /** What it runs without a permit of its own, light commands left out. */
  parts: Part[];
  /** Some of it runs under a permit of its own. */
  permitted: boolean;
}

/** Undefined for a line that cannot be parsed. */
export function readCommandLine(line: string, cwd: string): CommandLine | undefined {
  const pipelines = line.length > MAX_LINE ? undefined : parseShell(line, { groups: true });
  if (!pipelines) return undefined;
  const read: CommandLine = { parts: [], permitted: false };
  follow(pipelines, cwd, read, []);
  return { ...read, parts: read.parts.slice(0, MAX_PARTS) };
}

/**
 * Adds what `pipelines` run to `read`, and returns the directory that their shell ends in. It is undefined when only the shell can
 * tell it: what runs there is left out.
 */
function follow(pipelines: Pipeline[], cwd: string | undefined, read: CommandLine, exported: string[], shells = 0): string | undefined {
  let dir = cwd;
  let listDir = cwd;
  for (const { after, commands } of pipelines) {
    // The whole of `cd a && b &` is in the background: what follows it runs where it started.
    if (after === "&") dir = listDir;
    else if (after === ";") listDir = dir;
    const alone = commands.length === 1;
    const kept = withoutFilters(commands);
    const work: SimpleCommand[] = [];
    for (const command of kept) {
      if (command.group) {
        const end = follow(command.group.pipelines, dir, read, command.group.subshell ? [...exported] : exported, shells);
        if (alone && !command.group.subshell) dir = end;
        continue;
      }
      const script = shellScript(command.words);
      const { words, permitted } = unwrap(command.words);
      if (permitted) read.permitted = true;
      else if (script !== undefined) {
        const inner = shells < MAX_SHELLS ? parseShell(script, { groups: true }) : undefined;
        if (inner) follow(inner, dir, read, [...exported], shells + 1);
      } else if (MOVES.has(words[0].text)) {
        if (alone) dir = movedTo(words, dir);
      } else if (words[0].text === "export") exported.push(...words.slice(1).map(({ text }) => text));
      else if (!isLight(words) && !isFilter(command)) work.push(command);
    }
    if (dir === undefined) continue;
    const at = { dir, exported: [...exported] };
    if (work.length > 1 && work.length === kept.length) read.parts.push({ commands: work, ...at });
    read.parts.push(...work.map((command) => ({ commands: [command], ...at })));
  }
  return dir;
}

const MOVES = new Set(["cd", "pushd", "popd"]);

function movedTo(words: Word[], from: string | undefined): string | undefined {
  const start = from ?? (words[1] && isAbsolute(fromHome(words[1].text)) ? "/" : undefined);
  return start === undefined ? undefined : directoryEntered(words, start);
}

/** What each part is recognised as; `whole` is the line as one job, when none of it has a permit of its own. */
export function jobsOf(line: string, cwd: string, { parts, permitted }: CommandLine): { whole?: JobIdentity; parts: JobIdentity[] } {
  const whole = permitted ? undefined : jobOf(line, cwd);
  return { ...(whole && { whole }), parts: parts.map(({ commands, dir }) => recognisePart(commands, dir)) };
}

export interface FoundDeclared {
  entry: DeclaredCommand;
  /** Where the line runs it. */
  dir: string;
}

/** The commands that the repository of each part declares and that the line runs. */
export function declaredIn({ parts }: CommandLine): FoundDeclared[] {
  const runs = singles(parts);
  const found = new Map<string, FoundDeclared>();
  for (const dir of new Set(runs.map((run) => run.dir))) {
    const file = declaredCommands(dir);
    for (const { line, entry } of file?.commands ?? []) {
      const declared = singles(readCommandLine(line.trim(), file!.dir)?.parts ?? []);
      const matching = declared.map((one) => {
        const at = one.dir === file!.dir ? dir : one.dir;
        return runs.find((run) => realpathOr(run.dir) === realpathOr(at) && isRunBy(one, run));
      });
      if (matching.length && matching.every((run) => run)) found.set(`${dir} ${line}`, { entry, dir: matching[0]!.dir });
    }
  }
  return [...found.values()];
}

/** A command as it is compared with a declared one. */
interface Single {
  dir: string;
  /** An installed one by its name, another by its path. */
  program: string;
  words: Word[];
  variables: string[];
}

function singles(parts: Part[]): Single[] {
  return parts.flatMap(({ commands, dir, exported }) => {
    if (commands.length > 1) return [];
    const { words, variables } = unwrap(commands[0].words);
    const at = scriptIndex(words);
    const program = words[at];
    const byName = goesByName(program.text, new Place(dir, new Set())) && !(at > 0 && isFile(program));
    return [{ dir, program: byName ? programName(program.text) : pathOf(program.text, dir), words: words.slice(at + 1).filter(({ text }) => text !== "--"), variables: [...exported, ...variables] }];
  });
}

const pathOf = (text: string, dir: string) => realpathOr(resolve(realpathOr(dir), fromHome(text)));

/**
 * Whether `run` is the declared command: the same program, with its variables and all its words, their paths leading to the same
 * places. What is added must be options that do not say where nor on what it works, as it may be a much smaller job then: any
 * other word may be a target, so it cannot be told.
 */
function isRunBy(declared: Single, run: Single): boolean {
  if (run.program !== declared.program || !declared.variables.every((set) => run.variables.includes(set))) return false;
  const makes = subcommandsOf(run.program, []) > 1;
  if (makes && run.variables.some((set) => !declared.variables.includes(set) && NARROWING.test(set))) return false;
  const added = [...run.words];
  for (const word of declared.words) {
    const at = added.findIndex((other) => sameWord(word, declared.dir, other, run.dir));
    if (at === -1) return false;
    added.splice(at, 1);
  }
  return added.every(({ text }) => (makes && isSetting(text)) || AMOUNT.test(text) || (/^-./.test(text) && !choosesWork(text, run.program, makes)));
}

/** A variable of the environment that a build file may read to choose its work. Most others, such as `JAVA_HOME`, do not. */
const NARROWING = /^(?:\w+_)?(?:T|TESTS?|SPECS?|SUITES?|CASES?|ONLY|SKIP|FILTER|GREP|MATCH|PATTERN|PKGS?|PACKAGES?|MODULES?|FILES?|ARGS)=/i;

/** The variables given to make as arguments that say how it works. Those not known may name what it works on, as `TESTS=one` does. */
const SETTINGS = new Set("V VERBOSE Q DEBUG CI CC CXX LD AR CFLAGS CXXFLAGS CPPFLAGS LDFLAGS NO_COLOR FORCE_COLOR TERM LANG LC_ALL TZ PATH".split(" "));
const isSetting = (text: string) => SETTINGS.has(/^(\w+)[:+?]?=/.exec(text)?.[1] ?? "");

/** The value of an option such as `-j 8` or `-n auto`. */
const AMOUNT = /^(?:\d+(?:\.\d+)?%?|auto)$/;

function sameWord(a: Word, aDir: string, b: Word, bDir: string): boolean {
  if (!isPath(a) && !isPath(b)) return a.text === b.text;
  return pathOf(a.text, aDir) === pathOf(b.text, bDir);
}

/** A name without "/" nor extension may be a directory or a target: it is one only beside a path. */
const isPath = (word: Word) => !/^[-@$]|=|:\/\//.test(word.text) && (word.text.includes("/") || /^\.\.?$/.test(word.text) || isFile(word));

/** Options that say where a command works, or on what part of its work, by their names. */
const CHOOSING = new Set(
  (
    "--directory --dir --cwd --chdir --prefix --root --rootdir --rootDir --workspace --package --packages --filter --project --projects --manifest-path --file --makefile --config --exclude --ignore --scope " +
    "--grep --match --only --run --bin --example --lib --test --testNamePattern --testPathPattern --testPathPatterns --test-name-pattern --tests --shard --last-failed --lf --changed --onlyChanged --related --skip"
  ).split(" "),
);
const CHOOSING_OF_GO = /^-(?:C|run|skip|bench|fuzz|list)$/;
/** The same for the tools whose long options start with one dash. */
const CHOOSING_OF_TOOL: Record<string, RegExp> = {
  go: CHOOSING_OF_GO,
  gotestsum: CHOOSING_OF_GO,
  gotest: CHOOSING_OF_GO,
  richgo: CHOOSING_OF_GO,
  mvn: /^-(?:f|file|pl|projects|rf|N|P.+)$/,
  xcodebuild: /^-(?:project|workspace|scheme|target|testPlan|only-testing.*|skip-testing.*)$/,
};
/** The same for those of one letter of the other tools, whose value may be stuck to them. */
const CHOOSING_LETTERS = /^-[Cfgkmptw]/;
const CHOOSING_LETTERS_OF_MAKE = /^-[CfI]/;
/** A property of Maven or Gradle that picks or skips tests. */
const PROPERTY_OF_TESTS = /^-[DP].*(?:test|skip)/i;

function choosesWork(option: string, tool: string, makes: boolean): boolean {
  const name = option.replace(/=.*/s, "");
  if (CHOOSING.has(name) || (makes && PROPERTY_OF_TESTS.test(name))) return true;
  if (Object.hasOwn(CHOOSING_OF_TOOL, tool)) return CHOOSING_OF_TOOL[tool].test(name);
  return (makes ? CHOOSING_LETTERS_OF_MAKE : CHOOSING_LETTERS).test(option);
}
