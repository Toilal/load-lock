/**
 * Takes apart a command line that an agent is about to run, to tell which of its
 * parts is a job that a repository declares or that is known from its runs. As
 * for the recognition of a job, nothing of it is run, and it is not trusted.
 */
import { subcommandsOf } from "./command-tools.js";
import { type DeclaredCommand, declaredCommands } from "./heavy-commands.js";
import type { JobIdentity } from "./protocol.js";
import { describeCommand, type DescribedCommand, directoryEntered, isFilter, isLight, jobOf, Place, recognisePart, shellScript, unwrap, withoutFilters } from "./recognise.js";
import { parseShell, type Pipeline, type SimpleCommand } from "./shell-words.js";

const MAX_LINE = 64 * 1024;
const MAX_PARTS = 30;
const MAX_SHELLS = 5;

/** A command, or a pipeline of several, and where it runs. */
export interface Part {
  commands: SimpleCommand[];
  dir: string;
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
  follow(pipelines, cwd, read, 0);
  return { ...read, parts: read.parts.slice(0, MAX_PARTS) };
}

/** Adds what `pipelines` run to `read`, and returns the directory that their shell ends in. */
function follow(pipelines: Pipeline[], cwd: string, read: CommandLine, shells: number): string {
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
        const end = follow(command.group.pipelines, dir, read, shells);
        if (alone && !command.group.subshell) dir = end;
        continue;
      }
      const script = shellScript(command.words);
      const { words, permitted } = unwrap(command.words);
      const entered = alone ? directoryEntered(words, dir) : undefined;
      if (permitted) read.permitted = true;
      else if (script !== undefined) {
        const inner = shells < MAX_SHELLS ? parseShell(script, { groups: true }) : undefined;
        if (inner) follow(inner, dir, read, shells + 1);
      } else if (entered !== undefined) dir = entered;
      else if (!isLight(words) && !isFilter(command) && words[0].text !== "cd") work.push(command);
    }
    if (work.length > 1 && work.length === kept.length) read.parts.push({ commands: work, dir });
    read.parts.push(...work.map((command) => ({ commands: [command], dir })));
  }
  return dir;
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
  const described = parts.flatMap(({ commands, dir }) => (commands.length === 1 ? [{ dir, command: describe(commands[0], dir) }] : []));
  const found = new Map<string, FoundDeclared>();
  for (const dir of new Set(described.map((part) => part.dir))) {
    const file = declaredCommands(dir);
    for (const { line, entry } of file?.commands ?? []) {
      const declared = readCommandLine(line.trim(), file!.dir)?.parts.filter(({ commands }) => commands.length === 1) ?? [];
      const runs = declared.map(({ commands: [command], dir: at }) =>
        described.find((part) => (at === file!.dir ? part.dir === dir : part.dir === at) && isRunBy(describe(command, part.dir), part.command)),
      );
      if (runs.length && runs.every((run) => run)) found.set(`${dir} ${line}`, { entry, dir: runs[0]!.dir });
    }
  }
  return [...found.values()];
}

const describe = ({ words }: SimpleCommand, dir: string): DescribedCommand => describeCommand(words, new Place(dir, new Set()), new Set());

/** Whether `run` is the declared command, maybe with more options. On other files or targets it is another job, maybe a much smaller one. */
function isRunBy(declared: DescribedCommand, run: DescribedCommand): boolean {
  const takesTargets = subcommandsOf(declared.toolName, []) > 1;
  return (
    run.tool === declared.tool &&
    (takesTargets ? includesAll(run.subcommands, declared.subcommands) : sameWords(run.subcommands, declared.subcommands)) &&
    sameWords(run.files, declared.files) &&
    sameWords(run.targets, declared.targets) &&
    includesAll(run.args, declared.args)
  );
}

const includesAll = (words: string[], wanted: string[]) => wanted.every((word) => words.includes(word));
const sameWords = (a: string[], b: string[]) => includesAll(a, b) && includesAll(b, a);
