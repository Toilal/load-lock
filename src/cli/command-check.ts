/**
 * Whether a shell command that an agent is about to run is heavy work without a
 * permit, and what to tell the agent then. A cooperative budget must not stop
 * anybody's work: whatever cannot be told lets the command start.
 */
import { needsText } from "../dashboard/view.js";
import type { LLClient } from "../shared/client.js";
import { type CommandLine, declaredIn, type FoundDeclared, jobsOf, readCommandLine } from "../shared/command-parts.js";
import { HEAVY_COMMANDS_FILE, visible } from "../shared/heavy-commands.js";
import { type ExplainJobResult, type Forecast, type HeavyCommands, type JobIdentity, type PendingResult, ProtocolError } from "../shared/protocol.js";
import { boundedText, MAX_CWD } from "../shared/text.js";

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

interface Verdict {
  setting: Exclude<HeavyCommands, "off">;
  text: string;
}

/** Undefined when the command may start and nothing is to be said. `held` gives the permits of the session. */
export async function checkCommand(c: LLClient, line: string, cwd: string, held: () => Promise<PendingResult["held"]>): Promise<Verdict | undefined> {
  const read = readCommandLine(line, cwd);
  if (!read?.parts.length) return undefined;
  await c.connect();
  const [{ config }, permits] = await Promise.all([c.request("get_config", {}), held()]);
  const setting = config.heavyCommands ?? "refuse";
  if (setting === "off" || permits.some(({ phase }) => phase === "claimed" || phase === "running_untracked")) return undefined;
  const declared = declaredIn(read);
  const learnt = declared.length ? [] : await learntHeavy(c, line, cwd, read);
  return declared.length || learnt.length ? { setting, text: message(setting, declared, learnt) } : undefined;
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
function message(setting: Verdict["setting"], declared: FoundDeclared[], learnt: Learnt[]): string {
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
    `${setting === "refuse" ? "Get a permit first" : "Next time, get a permit first"}: call the load-lock acquire tool with a short reason, the command${values}; once it is granted, start the command with run_with_permit. ` +
      `While it is queued, go on with light work. Without these tools: load-lock run --reason <why> --op-key <key> ${declared.length ? "--weight <declared weight> " : ""}-- <command>.`,
  ].join("\n");
}
