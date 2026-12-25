/** `load-lock stats` as text: a table, or a list where the terminal is too narrow for one. */
import type { DurationStats, EndedPermitStats, StatsResult } from "../shared/protocol.js";
import { fmtDuration, printable } from "../shared/text.js";
import { fmtClock, trunc } from "../dashboard/view.js";

const NONE = "-";
const GAP = "  ";
/** The least room left to the names in a table. */
const MIN_NAME = 24;

interface Row extends EndedPermitStats {
  name: string;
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

function table(title: string, rows: Row[], width: number): string[] {
  const columns = FIGURES.map(({ group = "", title, of }) => {
    const cells = [group, title, ...rows.map(of)];
    const size = Math.max(...cells.map((c) => c.length));
    return cells.map((c) => c.padStart(size));
  });
  const figures = [0, 1, ...rows.map((_, i) => i + 2)].map((line) => columns.map((cells) => GAP + cells[line]).join(""));
  const room = width - figures[0].length;
  if (room < MIN_NAME) return [title, ...rows.flatMap((row) => stacked(row, width))];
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

export function formatStats({ since, operations, agents, kept }: StatsResult, now: number, width: number): string {
  const counted = `since the daemon started at ${fmtClock(since)}, ${fmtDuration(Math.max(0, now - since))} ago`;
  if (operations.length === 0) return `no permit has ended ${counted}`;
  const agentName = (id: string, label?: string) => printable(label && label !== id ? `${label} (${id})` : id);
  return [
    `permits ended ${counted}`,
    "",
    ...table("operation", operations.map((o) => ({ ...o, name: printable(o.operation) })), width),
    "",
    ...table("agent", agents.map((a) => ({ ...a, name: agentName(a.agentId, a.agentLabel) })), width),
    "",
    "wait: from the request to the permit; held: from the permit to its end",
    "reclaimed: permits taken back, counted apart (median time held)",
    `figures: the last ${kept.permitsPerOperation} permits of each of the last ${kept.operations} operations`,
  ].join("\n");
}
