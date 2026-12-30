/**
 * The commands of the CLI with their flags: one table behind the parsing, the
 * refusals and the help texts.
 */

/** A mistake in the command line, reported without a stack trace. */
export class UsageError extends Error {}

/** Every flag, with its type; `value` is how the help shows what it takes. */
const FLAGS = {
  help: { type: "boolean" },
  version: { type: "boolean" },
  json: { type: "boolean" },
  admin: { type: "boolean" },
  all: { type: "boolean" },
  apart: { type: "boolean" },
  agent: { type: "string", value: "<id>" },
  author: { type: "string", value: "<name>" },
  capture: { type: "boolean" },
  capacity: { type: "number", value: "<n>" },
  check: { type: "boolean" },
  command: { type: "string", value: "<command line>" },
  create: { type: "boolean" },
  cwd: { type: "string", value: "<dir>" },
  "ended-session": { type: "string", value: "<session>" },
  epoch: { type: "number", value: "<epoch>" },
  "expected-version": { type: "number", value: "<n>" },
  follow: { type: "boolean" },
  harness: { type: "string", value: "<name>" },
  "heavy-commands": { type: "string", value: "refuse|remind|off" },
  "heavy-work-heuristic": { type: "string", value: "<text>" },
  id: { type: "string", value: "<request-id>" },
  job: { type: "string", value: "<request-id>" },
  label: { type: "string", value: "<text>" },
  "label-prefix": { type: "string", value: "<text>" },
  legacy: { type: "boolean" },
  "lower-priority": { type: "string", value: "on|off" },
  "max-turn-wait-ms": { type: "number", value: "<ms>" },
  "max-wait-ms": { type: "number", value: "<ms>" },
  mode: { type: "string", value: "fixed|auto" },
  "no-queue": { type: "boolean" },
  offer: { type: "string", value: "<token>" },
  "offer-timeout-ms": { type: "number", value: "<ms>" },
  once: { type: "boolean" },
  "op-key": { type: "string", value: "<key>" },
  outcome: { type: "string", value: "success|failure" },
  permit: { type: "string", value: "<token>" },
  pid: { type: "number", value: "<pid>" },
  pin: { type: "string", value: "path|version|none" },
  pool: { type: "string", value: "<name>" },
  project: { type: "string", value: "<dir>" },
  reason: { type: "string", value: "<text>" },
  remove: { type: "boolean" },
  "sample-footprint": { type: "string", value: "on|off" },
  since: { type: "number", value: "<id>" },
  "start-timeout-ms": { type: "number", value: "<ms>" },
  "status-file": { type: "string", value: "<file>" },
  timeout: { type: "number", value: "<ms>" },
  "untracked-lease-ms": { type: "number", value: "<ms>" },
  "wait-ms": { type: "number", value: "<ms>" },
  weight: { type: "number", value: "<n>" },
  yes: { type: "boolean" },
} as const satisfies Record<string, { type: "boolean" } | { type: "string" | "number"; value: string }>;

type FlagName = keyof typeof FLAGS;
type FlagOf<T> = { [K in FlagName]: (typeof FLAGS)[K]["type"] extends T ? K : never }[FlagName];
export type BooleanFlag = FlagOf<"boolean">;
export type NumberFlag = FlagOf<"number">;
export type StringFlag = FlagOf<"string">;

/** Accepted by every command; `json` is listed by those whose output it changes. */
const COMMON_FLAGS: FlagName[] = ["help", "version", "json"];

export interface Command {
  /** The primary name, then its aliases. */
  names: string[];
  desc: string;
  required?: FlagName[];
  optional?: FlagName[];
  /** The one word it takes, as the help shows it; without it, any word is refused. */
  word?: string;
  /** The flag to suggest when its name is given as a word. */
  flagAsWord?: FlagName;
  /** What follows the flags is a command line of its own, taken as typed. */
  runs?: true;
  /** A mistake in the flags or the words is ignored instead of refused. */
  lenient?: true;
}

export const COMMAND_GROUPS: { title: string; items: Command[] }[] = [
  {
    title: "permit operations",
    items: [
      { names: ["acquire"], desc: "request a permit; --weight is the share of the pool's capacity it takes: 1, the default, for an ordinary build, 2 for about twice as much; --command is the command to run, which only serves to recognise the job", required: ["op-key", "reason"], optional: ["command", "pool", "weight", "agent", "label", "label-prefix", "cwd", "wait-ms", "no-queue"] },
      { names: ["claim"], desc: "claim an offered permit before its window expires (--agent: the one that acquired)", required: ["offer"], optional: ["agent"] },
      { names: ["release"], desc: "release a held permit, given by --permit or LOAD_LOCK_PERMIT", optional: ["permit", "outcome", "reason"] },
      { names: ["cancel"], desc: "cancel a queued/offered/paused request of yours; --admin cancels anyone's and force-releases a held permit; --ended-session names the session (LOAD_LOCK_SESSION of acquire and rejoin) that has ended, and cancels the request only when nothing else relies on it", required: ["id"], optional: ["agent", "admin", "ended-session"] },
      { names: ["decline"], desc: "decline an offered permit (capacity passes to the next waiter)", required: ["offer"] },
      { names: ["rejoin"], desc: "rejoin the queue after your offer expired or you declined", required: ["id"], optional: ["agent"] },
      { names: ["mark-started"], desc: "mark a permit, given by --permit or LOAD_LOCK_PERMIT, as started when no pid can be attached", optional: ["permit"] },
      { names: ["mark-stopping"], desc: "tell that the job of a permit, given by --permit or LOAD_LOCK_PERMIT, is about to be stopped: nothing is learnt of its run; starts no daemon", optional: ["permit"] },
      { names: ["attach-pid"], desc: "tie a running process and its process group to a permit, given by --permit or LOAD_LOCK_PERMIT (auto-release on exit); without --pid, the shell that runs this command: attach-pid --permit <token> && <command>; --command is that of the process, when it is not the one given to acquire, run in the current directory unless it starts with cd <dir> &&", optional: ["pid", "permit", "command"] },
      { names: ["heartbeat"], desc: "renew the untracked-permit lease of an agent (adapters call this periodically)", optional: ["agent"] },
    ],
  },
  {
    title: "waiting & running",
    items: [
      { names: ["wait"], desc: "sleep until a queued request's turn (--id), auto-claiming the offer — or until a heavy job finishes (--job), which exits 0 whatever the job's own exit code, unknown to the daemon", optional: ["id", "job", "agent", "timeout"] },
      { names: ["run"], desc: "acquire (or reuse, with --permit or LOAD_LOCK_PERMIT) a permit and run a command under it, exiting with its code; --status-file gets in JSON whether the command started, a warning when it does not fit beside the other jobs, its exit code once it has ended and, when the run refused it, why; --capture, with it, sends the output of the command to a file that it names, to read then remove", optional: ["permit", "op-key", "reason", "pool", "weight", "agent", "label", "label-prefix", "cwd", "wait-ms", "no-queue", "status-file", "capture"], runs: true },
    ],
  },
  {
    title: "read-only",
    items: [
      { names: ["status"], desc: "pools, holders, offers, queue — the machine-wide view", optional: ["pool", "json"] },
      { names: ["pending"], desc: "your outstanding offers, queue entries and paused requests", optional: ["agent"] },
      { names: ["stats"], desc: "how long permits were waited for and held since the daemon started, per operation and per agent, and what each job is expected to need, by project; starts no daemon", optional: ["json"] },
      { names: ["explain"], desc: "what a command, given between quotes, or a job, by its id in stats, is taken for: what of it was ignored, its last runs and where its forecast comes from; the command is not run; --apart has it learnt apart from the commands that differ by their files or variables only (once forgotten, it is learnt with them again, without its past runs)", word: "<command line> | <job id>", optional: ["cwd", "apart", "json"] },
      { names: ["events"], desc: "event log of the running daemon", optional: ["since", "epoch", "agent", "follow"] },
      { names: ["inspect", "machine"], desc: "machine resources (incl. cgroup limits) and current pressure" },
      { names: ["config", "get-config"], desc: "current configuration" },
      { names: ["dashboard", "top"], desc: "full-screen live dashboard, read-only (never acquires)", optional: ["once"] },
      { names: ["version"], desc: "print this CLI copy's version" },
    ],
  },
  {
    title: "configuration",
    items: [
      {
        names: ["configure"],
        desc: "change configuration (compare-and-swap); --pool takes --capacity, with --create for a new pool, --mode or --remove; with --mode auto, a pool grants by what the jobs are expected to need instead of its capacity",
        required: ["reason"],
        optional: ["author", "expected-version", "pool", "capacity", "mode", "create", "remove", "offer-timeout-ms", "max-wait-ms", "max-turn-wait-ms", "start-timeout-ms", "untracked-lease-ms", "sample-footprint", "lower-priority", "heavy-commands", "heavy-work-heuristic"],
      },
    ],
  },
  {
    title: "learnt jobs",
    items: [
      { names: ["forget"], desc: "forget what was learnt of a job, given as to explain, or of all with --all", word: "<command line> | <job id>", optional: ["cwd", "all", "json"] },
    ],
  },
  {
    title: "service & diagnostics",
    items: [
      { names: ["service"], desc: "daemon lifecycle; status, the default, starts nothing (--timeout bounds the stop phase of stop and restart, the answer of the daemon for start)", word: "start | stop | restart | status", optional: ["timeout", "json"] },
      { names: ["update"], desc: "check npm for a newer version, install it via the detected package manager, then `service restart` (--check is a dry run; refuses repo checkouts / opencode-managed copies)", optional: ["check", "json"], flagAsWord: "check" },
      { names: ["doctor"], desc: "health report, warnings first: daemon, state dir, socket, log, machine, versions + copies, harness hooks; starts the daemon when none runs", optional: ["json"] },
      { names: ["recover"], desc: "recover list (the default; alias orphans): every held permit with diagnostics; recover force-release: print the holder and the job of --id, then release its permit without asking", word: "list | force-release", optional: ["id", "json"] },
    ],
  },
  {
    title: "setup & docs",
    items: [
      { names: ["install"], desc: "install the load-lock adapter for a harness (claude-code: with the plugin enabled, moves the loose wiring out; --legacy keeps it; opencode: --pin defaults to path = this copy's directory)", required: ["harness"], optional: ["project", "legacy", "pin", "json"] },
      { names: ["uninstall"], desc: "remove what install added", required: ["harness"], optional: ["project", "json"] },
      { names: ["setup"], desc: "inventory every load-lock integration across all harnesses and plan the recommended layout (dry run); --yes applies it", optional: ["project", "yes", "json"] },
      { names: ["hook"], desc: "harness hook handlers (called by integrations, not humans)", lenient: true },
      { names: ["mcp"], desc: "run the MCP stdio server (same as the load-lock-mcp binary; started by harnesses, not humans)" },
      { names: ["agent-guide"], desc: "print the full agent guide" },
      { names: ["help"], desc: "this usage; also bare load-lock, --help, -h; help <command> or <command> -h for one line", word: "<command>" },
    ],
  },
];

/** What the CLI exits with, as the help prints it. */
export const EXIT_CODES: [code: number, meaning: string][] = [
  [0, "ok; for wait --job, the job has ended"],
  [1, "update available (update --check)"],
  [64, "usage: the command line is wrong, nothing was done"],
  [65, "refused by the daemon (invalid value, unknown id, configuration changed meanwhile), or a config file left as it is"],
  [68, "not granted yet (queued, paused, denied), or the job still runs: nothing to start"],
  [69, "an offer, a request or a permit that cannot be used as asked: expired, lost, already in use, another agent's, for acquire and wait --id, of a work that already runs (the JSON says granted), or for wait, gone or unknown (live under another agent id when the JSON has owner_agent_id); or no daemon reached (doctor, service status, stats)"],
  [70, "internal error, daemon unreachable, failed service or update"],
];

/** How `run` adds to them. */
export const RUN_EXIT_CODES = "run exits with the code of its command, 128 + n when signal n ended it, 127 when it cannot start";

export function findCommand(name: string): Command | undefined {
  return COMMAND_GROUPS.flatMap((g) => g.items).find((c) => c.names.includes(name));
}

/** The description of a command followed by the word and the flags it takes. */
export function describe(command: Command): string {
  const show = (name: FlagName) => {
    const flag = FLAGS[name];
    return flag.type === "boolean" ? `--${name}` : `--${name} ${flag.value}`;
  };
  const synopsis = [
    ...(command.word ? [`[${command.word}]`] : []),
    ...(command.required ?? []).map(show),
    ...(command.optional ?? []).map((name) => `[${show(name)}]`),
    ...(command.runs ? ["-- <cmd>"] : []),
  ].join(" ");
  return synopsis ? `${command.desc}: ${synopsis}` : command.desc;
}

export interface ParsedArgs {
  /** The command as typed; none when only flags were given. */
  name?: string;
  /** The words after the command; for `run`, the command line to execute. */
  rest: string[];
  values: Partial<Record<FlagName, string | number | boolean>>;
  help: boolean;
  /** What is wrong with the flags or the words. */
  error?: string;
}

const isHelp = (word: string) => word === "-h" || word === "--help";
const isFlag = (word: string) => word.startsWith("-") && word !== "-";

export function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { rest: [], values: {}, help: false };
  const given: { name: string; typed: string }[] = [];
  let error: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (isHelp(word)) {
      parsed.help = true;
      continue;
    }
    if (word === "--") {
      const words = argv.slice(i + 1);
      parsed.name ??= words.shift();
      parsed.rest.push(...words);
      break;
    }
    if (!isFlag(word)) {
      if (parsed.name === undefined) {
        parsed.name = word;
      } else if (findCommand(parsed.name)?.runs) {
        parsed.rest = argv.slice(i);
        break;
      } else {
        parsed.rest.push(word);
      }
      continue;
    }

    const eq = word.indexOf("=");
    const typed = eq === -1 ? word : word.slice(0, eq);
    const inline = eq === -1 ? undefined : word.slice(eq + 1);
    const name = typed.startsWith("--") ? typed.slice(2) : typed;
    given.push({ name, typed });
    if (!isKnown(name)) continue;

    const { type } = FLAGS[name];
    if (type === "boolean") {
      if (inline !== undefined) error ??= `${typed} takes no value`;
      parsed.values[name] = true;
      continue;
    }
    const next = argv[i + 1];
    const value = inline ?? (next === undefined || next.startsWith("--") || isHelp(next) ? undefined : argv[++i]);
    if (value === undefined) {
      error ??= `${typed} needs a value` + (type === "string" ? ` (${typed}=<value> for one that starts with --)` : "");
    } else if (type === "string") {
      parsed.values[name] = value;
    } else if (value.trim() === "" || !Number.isFinite(Number(value))) {
      error ??= `${typed} must be a number, got "${value}"`;
    } else {
      parsed.values[name] = Number(value);
    }
  }

  const command = findCommand(parsed.name ?? "status");
  if (command?.lenient) return parsed;
  const accepted = command && [...new Set([...COMMON_FLAGS, ...(command.required ?? []), ...(command.optional ?? [])])];
  const unknown = given.find(({ name }) => (accepted ? !(accepted as string[]).includes(name) : !isKnown(name)));
  if (unknown) {
    const near = accepted && closest(unknown.name, accepted);
    error = `unknown flag ${unknown.typed}`;
    if (near) error += ` — did you mean --${near}?`;
    else if (accepted) error += ` (it takes ${accepted.map((name) => `--${name}`).join(", ")})`;
  }
  const extra = command && !command.runs ? parsed.rest[command.word ? 1 : 0] : undefined;
  if (extra !== undefined) {
    error ??= `unexpected word "${extra}"` + (command?.word ? ` after "${parsed.rest[0]}"` : "") + (extra === command?.flagAsWord ? ` — did you mean --${extra}?` : "");
  }
  if (error) parsed.error = command ? `${command.names[0]}: ${error}` : error;
  return parsed;
}

function isKnown(name: string): name is FlagName {
  return Object.hasOwn(FLAGS, name);
}

/** The flag that `name` is likely a mistyping of. */
function closest(name: string, candidates: FlagName[]): FlagName | undefined {
  const [best] = candidates
    .map((candidate) => ({ candidate, distance: candidate.startsWith(name) ? 1 : editDistance(name, candidate) }))
    .sort((a, b) => a.distance - b.distance);
  return best.distance <= Math.max(1, Math.floor(name.length / 3)) ? best.candidate : undefined;
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}
