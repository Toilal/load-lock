/** `load-lock stats` as text: a table, or a list where the terminal is too narrow for one. */
import type { DurationStats, EndedPermitStats, ExplainJobResult, FootprintStats, Forecast, JobIdentity, JobRun, LearntJob, MemoryKind, StatsResult } from "../shared/protocol.js";
import { fmtDuration, printable } from "../shared/text.js";
import { fmtBytes, fmtClock, needsText, trunc } from "../dashboard/view.js";

const NONE = "-";
const GAP = "  ";
/** The least room left to the names in a table. */
const MIN_NAME = 24;

interface Row extends EndedPermitStats {
  name: string;
  footprint?: FootprintStats;
}

interface Figure {
  group?: string;
  title: string;
  of: (row: Row) => string;
}

const median = (d?: DurationStats) => (d ? fmtDuration(d.medianMs) : NONE);
const longest = (d?: DurationStats) => (d ? fmtDuration(d.longestMs) : NONE);

/** How many, and the median time they were held. */
const reclaimedText = ({ reclaimed: { count, held } }: Row) => (count ? `${count} (${median(held)})` : NONE);

const FIGURES: Figure[] = [
  { title: "permits", of: (r) => String(r.completed.count) },
  { group: "wait", title: "median", of: (r) => median(r.completed.wait) },
  { title: "longest", of: (r) => longest(r.completed.wait) },
  { group: "held", title: "median", of: (r) => median(r.completed.held) },
  { title: "longest", of: (r) => longest(r.completed.held) },
  { title: "reclaimed", of: reclaimedText },
];

const FOOTPRINT: Figure[] = [
  { group: "cores", title: "median", of: (r) => (r.footprint ? r.footprint.medianCores.toFixed(1) : NONE) },
  { group: "memory", title: "highest", of: (r) => (r.footprint ? fmtBytes(r.footprint.highestMemoryBytes) : NONE) },
];

const SHARED_PAGES: Record<string, string> = {
  pss: "shared pages divided among the processes",
  rss: "shared pages counted for each process",
  private: "shared pages left out",
};

function table(title: string, rows: Row[], width: number, figuresShown = FIGURES): string[] {
  const columns = figuresShown.map(({ group = "", title, of }) => {
    const cells = [group, title, ...rows.map(of)];
    const size = Math.max(...cells.map((c) => c.length));
    return cells.map((c) => c.padStart(size));
  });
  const figures = [0, 1, ...rows.map((_, i) => i + 2)].map((line) => columns.map((cells) => GAP + cells[line]).join(""));
  const room = width - figures[0].length;
  if (room < MIN_NAME && figuresShown === FIGURES) return [title, ...rows.flatMap((row) => stacked(row, width))];
  const names = ["", title, ...rows.map((r) => trunc(r.name, room))];
  const size = Math.max(...names.map((n) => n.length));
  return names.map((name, line) => (name.padEnd(size) + figures[line]).trimEnd());
}

function stacked(row: Row, width: number): string[] {
  const { count, wait, held } = row.completed;
  return [
    GAP + trunc(row.name, width - GAP.length),
    `    permits    ${count}`,
    ...(count ? [`    wait       ${median(wait)}, at most ${longest(wait)}`, `    held       ${median(held)}, at most ${longest(held)}`] : []),
    ...(row.reclaimed.count ? [`    reclaimed  ${reclaimedText(row)}`] : []),
  ];
}

export function formatStats(stats: StatsResult, now: number, width: number): string {
  return [...(stats.jobs?.length ? [learntJobs(stats.jobs, now, width), ""] : []), endedPermits(stats, now, width)].join("\n");
}

function endedPermits({ since, operations, agents, kept, footprints }: StatsResult, now: number, width: number): string {
  const counted = `since the daemon started at ${fmtClock(since)}, ${fmtDuration(Math.max(0, now - since))} ago`;
  const unmeasured = !footprints?.on
    ? []
    : !footprints.supported
      ? ["cores, memory: not sampled on this platform"]
      : footprints.failure
        ? [`cores, memory: the last sample failed: ${printable(footprints.failure)}`]
        : undefined;
  if (operations.length === 0) return [`no permit has ended ${counted}`, ...(unmeasured ?? [])].join("\n");
  const named = operations.map((o) => ({ ...o, name: printable(o.operation) }));
  const measured = named.filter((o) => o.footprint);
  return [
    `permits ended ${counted}`,
    "",
    ...table("operation", named, width),
    ...(measured.length ? ["", ...table("footprint", measured, width, FOOTPRINT)] : []),
    "",
    ...table("agent", agents.map((a) => ({ ...a, name: printable(a.agentId) })), width),
    "",
    "wait: from the request to the permit; held: from the permit to its end",
    "reclaimed: permits taken back, counted apart (median time held)",
    ...(measured.length
      ? [
          "cores, memory: samples of the processes of each job; what another program runs for it, as a container, is missed",
          `cores: the average of a job; memory: the most in one sample, ${SHARED_PAGES[measured[0].footprint!.latest.memory]}`,
          ...(unmeasured ?? []),
        ]
      : (unmeasured ?? ["cores, memory: sampled, no job measured yet"])),
    `figures: the last ${kept.permitsPerOperation} permits of each of the last ${kept.operations} operations`,
  ].join("\n");
}

// -------------------------------------------------------------- learnt jobs

/** In the text: `--json` gives them all. */
const JOBS_SHOWN = 50;

export const shortId = ({ id }: Pick<LearntJob, "id">): string => id.slice(0, 8);

const plural = (count: number, what: string) => `${count} ${what}${count === 1 ? "" : "s"}`;
const ago = (at: number, now: number) => `${fmtDuration(Math.max(0, now - at))} ago`;

const FROM: Record<Forecast["from"], string> = { job: "of this job", family: "of other jobs of its family", project: "of other jobs of its project" };
const confidenceText = ({ confidence, runs, from }: Forecast) => `${confidence}, from ${plural(runs, "run")} ${FROM[from]}`;

const NOT_LEARNT: Record<string, string> = { stopped: "stopped", reclaimed: "its permit was taken back", ended_early: "ended much sooner than usual, without a known success" };
const notLearntText = ({ notLearnt, untimed }: JobRun) =>
  notLearnt ? `nothing learnt: ${NOT_LEARNT[notLearnt] ?? "of no use to a forecast"}` : untimed ? "only its memory learnt: the machine slept, its clock changed, or the job was lowered for want of CPU" : "";

const gap = (used?: number, expected?: number) => {
  if (used === undefined || !expected) return "";
  const percent = Math.round((used / expected - 1) * 100);
  return ` (${percent < 0 ? "" : "+"}${percent}%)`;
};

/** Duration, cores and memory; for a run, with the gap to the forecast that it had. */
function needs({ durationMs, cores, memoryBytes, memory }: Partial<Pick<Forecast, "durationMs" | "cores" | "memoryBytes" | "memory">>, expected?: Forecast): string[] {
  const comparable = expected?.memory === memory ? expected?.memoryBytes : undefined;
  return [
    durationMs === undefined ? NONE : fmtDuration(durationMs) + gap(durationMs, expected?.durationMs),
    cores === undefined ? NONE : `${cores.toFixed(1)} cores${gap(cores, expected?.cores)}`,
    memoryBytes === undefined ? NONE : fmtBytes(memoryBytes) + gap(memoryBytes, comparable),
  ];
}

/** Rows of cells, each column as wide as its widest one. */
function aligned(rows: string[][]): string[] {
  const sizes = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(sizes[column])).join(GAP).trimEnd());
}

function learntJobs(jobs: LearntJob[], now: number, width: number): string {
  const shown = jobs.slice(0, JOBS_SHOWN);
  const byProject = new Map<string, LearntJob[]>();
  for (const job of shown) {
    const same = byProject.get(job.project.id);
    if (same) same.push(job);
    else byProject.set(job.project.id, [job]);
  }
  const figures = aligned(shown.flatMap(({ forecast, last }) => [["forecast", ...needs(forecast ?? {})], ["last run", ...needs(last ?? {}, last?.expected)]]));
  const lines = ["what each job is expected to need, from its runs"];
  for (const same of byProject.values()) {
    lines.push("", `project ${same[0].project.name}`);
    for (const job of same) {
      const at = shown.indexOf(job) * 2;
      const { directory, variant, runs, forecast, last } = job;
      const title = `  ${shortId(job)}  ${job.job.name}${directory ? ` in ${directory}` : ""}${variant ? " (kept apart)" : ""}`;
      lines.push(
        trunc(title, width),
        `    ${plural(runs, "run")}, the last ${last ? ago(last.at, now) : "not known"}; confidence: ${forecast ? confidenceText(forecast) : "none"}`,
        `    ${figures[at]}`,
        ...(last ? [`    ${figures[at + 1]}${notLearntText(last) && `  ${notLearntText(last)}`}`] : []),
      );
    }
  }
  return [
    ...lines.map(printable),
    "",
    "forecast: of the next run, with a high value for the memory; last run: what it used, against the forecast it had then",
    "load-lock explain <id> tells where a forecast comes from, load-lock forget <id> forgets it",
    ...(jobs.length > shown.length ? [`${plural(jobs.length - shown.length, "job")} that ran before these: load-lock stats --json`] : []),
  ].join("\n");
}

/** `load-lock explain` as text. `recognised`: the command that was given, unless an id was. */
export function formatExplained({ learnt, history, forecast }: ExplainJobResult, recognised: JobIdentity | undefined, now: number): string {
  const { project, directory, job, family, ignored } = (recognised ?? learnt)!;
  const variants = [...new Set(history.map(({ variant }) => variant))];
  const several = variants.length > 1;
  const runs = history.map((run) => [
    ago(run.at, now),
    ...needs(run, run.expected),
    run.exitCode === undefined ? "" : `exit ${run.exitCode}`,
    run.alone ? "" : "beside others",
    several ? `variant ${run.variant?.slice(0, 4) ?? "none"}` : "",
    notLearntText(run),
  ]);
  return [
    `command   ${job.name}`,
    `project   ${project.name}${directory ? `, in ${directory}` : ""}`,
    `job       ${learnt ? `${shortId(learnt)}${learnt.variant ? ", kept apart from the other commands of its job" : ""}, ${plural(learnt.runs, "run")}` : "never ran"}`,
    `family    ${family.name}`,
    `ignored   ${ignored.join("; ") || "nothing"}`,
    `forecast  ${forecast ? `${needsText(forecast)}; confidence: ${confidenceText(forecast)}` : "none: neither this job nor another of its project has run"}`,
    ...(runs.length ? ["", "last runs, the gap to the forecast that each had in brackets", ...aligned(runs).map((row) => `  ${row}`)] : []),
    ...(several ? ["", "These runs differ by the names of their files or their variables. To have one learnt apart: load-lock explain '<its command>' --apart"] : []),
  ]
    .map(printable)
    .join("\n");
}
