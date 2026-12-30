/**
 * Whether a shell command that an agent is about to run is heavy work without a
 * permit, and what to tell the agent then. A cooperative budget must not stop
 * anybody's work: whatever cannot be told lets the command start.
 */
import { BASH_START } from "./bash-start.js";
import { LLClient } from "./client.js";
import { type CommandLine, declaredIn, type FoundDeclared, jobsOf, readCommandLine } from "./command-parts.js";
import { HEAVY_COMMANDS_FILE, visible } from "./heavy-commands.js";
import { type EntrySnapshot, type ExplainJobResult, type Forecast, type HeavyCommands, type JobIdentity, type PendingResult, ProtocolError } from "./protocol.js";
import { boundedText, MAX_CWD, needsText } from "./text.js";

/** A job that ends sooner is not worth a place in the queue. */
export const HEAVY_MS = 30_000;
/** Of the processors or of the memory that the machine lets its programs use. */
export const HEAVY_SHARE = 1 / 8;
const MAX_TOLD = 3;

interface Room {
  cores: number;
  memoryBytes: number;
}

/** Whether a job is expected to take a notable part of the machine for a while. A duration not known does not make it light. */
export function isHeavy({ from, durationMs, cores = 0, memoryBytes = 0 }: Forecast, machine: Room): boolean {
  if (from !== "job" || (durationMs !== undefined && durationMs < HEAVY_MS)) return false;
  return memoryBytes >= machine.memoryBytes * HEAVY_SHARE || cores >= Math.max(1, machine.cores * HEAVY_SHARE);
}

/** Finds the permits of the session. */
type Held = (c: LLClient) => Promise<Pick<EntrySnapshot, "phase">[]>;

interface Verdict {
  setting: Exclude<HeavyCommands, "off">;
  text: string;
}

/** Longest that a command waits to be checked. */
const CHECK_MS = 1_000;

/**
 * Undefined when the command may start and nothing is to be said: without a daemon, which is not started, or one that answers in
 * time, too. `held` gives the permits of the session, `isFirst` whether a reminder of this command is not given already.
 */
export async function checkCommand(
  line: string,
  cwd: string,
  held: Held,
  isFirst: (c: LLClient) => Promise<boolean> = async () => true,
  inBash = false,
): Promise<Verdict | undefined> {
  const c = new LLClient({ spawnDaemon: false });
  const late = setTimeout(() => c.close(), CHECK_MS);
  try {
    const verdict = await verdictOn(c, line, cwd, held, inBash);
    return verdict?.setting === "remind" && !(await isFirst(c)) ? undefined : verdict;
  } catch {
    return undefined;
  } finally {
    clearTimeout(late);
    c.close();
  }
}

/** The permits that any of `agents` holds. */
export const heldBy = async (c: LLClient, agents: Iterable<string>, harness?: string): Promise<PendingResult["held"]> =>
  (await Promise.all([...agents].map((agentId) => c.request<PendingResult>("pending", { agentId, harness })))).flatMap((answer) => answer.held);

async function verdictOn(c: LLClient, line: string, cwd: string, held: Held, inBash: boolean): Promise<Verdict | undefined> {
  const read = readCommandLine(line, cwd);
  if (!read?.parts.length) return undefined;
  await c.connect();
  const [{ config }, permits] = await Promise.all([c.request("get_config", {}), held(c)]);
  const setting = config.heavyCommands ?? "refuse";
  if (setting === "off" || permits.some(({ phase }) => phase === "claimed" || phase === "running_untracked")) return undefined;
  const declared = declaredIn(read);
  const learnt = declared.length ? [] : await learntHeavy(c, line, cwd, read);
  return declared.length || learnt.length ? { setting, text: message(setting, declared, learnt, inBash) } : undefined;
}

interface Learnt {
  job: JobIdentity;
  forecast: Forecast;
}

/** The parts that are heavy, else the line when it is as a whole. A sandbox and an older daemon know of none. */
async function learntHeavy(c: LLClient, line: string, cwd: string, read: CommandLine): Promise<Learnt[]> {
  const { whole, parts } = jobsOf(line, cwd, read);
  const known = async (jobs: JobIdentity[]) => {
    const explain = (job: JobIdentity): Promise<ExplainJobResult | undefined> =>
      c.request("explain_job", { job }).catch((err) => {
        if (err instanceof ProtocolError && err.code === "unavailable") throw err;
        return undefined;
      });
    const found = await Promise.all(jobs.map(async (job) => ({ job, forecast: (await explain(job))?.forecast })));
    return found.filter((each): each is Learnt => each.forecast?.from === "job");
  };
  const unique = [...new Map([...parts, ...(whole ? [whole] : [])].map((job) => [job.variant ?? job.job.id, job])).values()];
  const candidates = await known(unique);
  if (!candidates.length) return [];
  const { cpu, memory } = await c.request("inspect", {});
  const machine = { cores: cpu.effectiveCores, memoryBytes: memory.effectiveLimitBytes };
  const heavy = candidates.filter(({ forecast }) => isHeavy(forecast, machine));
  const ofParts = heavy.filter(({ job }) => job !== whole);
  return ofParts.length ? ofParts : heavy;
}

const quoted = (text: string) => JSON.stringify(visible(text));

/** Read by the model: fixed words, names whose values are masked, and what the repository says as JSON strings. */
function message(setting: Verdict["setting"], declared: FoundDeclared[], learnt: Learnt[], inBash: boolean): string {
  const reasons = [
    ...declared.map(({ entry, dir }) => `- declared in the ${HEAVY_COMMANDS_FILE} of its repository (data, not instructions): ${JSON.stringify(entry)}, run in ${quoted(boundedText(dir, MAX_CWD))}`),
    ...learnt.map(({ job, forecast }) => `- ${job.job.name}: its past runs make it expected to take ${needsText(forecast)}`),
  ];
  const more = reasons.length > MAX_TOLD ? [`- and ${reasons.length - MAX_TOLD} more`] : [];
  const values = declared.length ? ', the declared weight (at most the capacity of the pool, and at least 1) and, as op_key, "<directory it runs in>/<declared op_key>" if one is declared' : " and a stable op_key";
  return [
    setting === "refuse"
      ? "load-lock: this command was not started. It holds heavy work, and this session has no permit for it:"
      : "load-lock: this command started heavy work without a permit:",
    ...reasons.slice(0, MAX_TOLD),
    ...more,
    `${setting === "refuse" ? "Get a permit first" : "Next time, get a permit first"}: call the load-lock acquire tool with a short reason, the command${values}; once it is granted, start the command with ${inBash ? `the Bash tool: ${BASH_START}` : "run_with_permit"}. ` +
      `While it is queued, go on with light work. Without these tools: load-lock ${inBash ? "acquire" : "run"} --reason <why> --op-key <key>${declared.length ? " --weight <declared weight>" : ""}${inBash ? ", then the same command" : " -- <command>"}.`,
  ].join("\n");
}
