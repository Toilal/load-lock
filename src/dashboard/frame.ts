/**
 * The text layout of the dashboard, for `load-lock dashboard` (alias `top`)
 * and the OpenCode TUI panel.
 * Pure function: view-model in, lines out. A line is a list of segments, each
 * with the role of its text; a surface only gives the roles their colors.
 *
 * Deliberately zero-dependency: this keeps the published package lightweight
 * and makes the layout unit-testable.
 */
import {
  type DashboardView,
  type FeedState,
  type HolderCard,
  type PoolView,
  fmtBytes,
  fmtClock,
} from "./view.js";
import { fmtDuration } from "../shared/text.js";

export type Role = "base" | "dim" | "accent" | "good" | "warn" | "bad";

export interface Segment {
  text: string;
  role: Role;
}

export type Line = Segment[];

export const lineText = (line: Line): string => line.map((s) => s.text).join("");

const STATE: Record<FeedState, { label: string; role: Role; text: string }> = {
  live: { label: "LIVE", role: "good", text: "daemon: connected" },
  connecting: { label: "CONNECTING", role: "dim", text: "daemon: connecting…" },
  reconnecting: { label: "RECONNECTING", role: "bad", text: "daemon: not connected, retrying…" },
  down: { label: "DAEMON DOWN", role: "bad", text: "daemon: unreachable, still retrying" },
};

export function utilizationBar(frac: number, width = 10): string {
  const w = Math.max(3, width);
  const filled = Math.round(Math.min(1, Math.max(0, frac)) * w);
  return `${"#".repeat(filled)}${"-".repeat(w - filled)}`;
}

/** The line cut to `width`, with an ellipsis. */
function fit(line: Line, width: number): Line {
  if (lineText(line).length <= width) return line;
  const out: Line = [];
  let left = width - 1;
  for (const { text, role } of line) {
    if (text.length > left) {
      out.push({ text: text.slice(0, left) + "…", role });
      break;
    }
    out.push({ text, role });
    left -= text.length;
  }
  return out;
}

/** Rows of at most `width`, broken at spaces, and inside a word that is longer. */
function wrap(text: string, width: number): string[] {
  const rows: string[] = [];
  let row = "";
  const words = text.split(" ").flatMap((w) => (w.length > width ? w.match(new RegExp(`.{1,${width}}`, "g"))! : [w]));
  for (const word of words) {
    if (row && row.length + 1 + word.length > width) {
      rows.push(row);
      row = word;
    } else {
      row = row ? `${row} ${word}` : word;
    }
  }
  return [...rows, row];
}

/** What a holder is doing: its phase, with the pid or the deadline that goes with it. */
function holderMeta(h: HolderCard): string {
  if (h.phase === "claimed" && h.startDeadlineInMs !== undefined) return `${h.phaseLabel} · must start in ${fmtDuration(h.startDeadlineInMs)}`;
  if (h.phase === "running_tracked" && h.pid !== undefined) {
    return `${h.phaseLabel} · pid ${h.pid}` + (h.pgid !== undefined && h.pgid !== h.pid ? ` · pgid ${h.pgid}` : "");
  }
  if (h.phase === "running_untracked" && h.leaseDeadlineInMs !== undefined) return `${h.phaseLabel} · lease ends in ${fmtDuration(h.leaseDeadlineInMs)}`;
  return h.phaseLabel;
}

/** Nothing for the weight of an ordinary request. */
const weightText = ({ weight }: { weight: number }) => (weight > 1 ? ` · weight ${weight}` : "");

function poolLines(p: PoolView): Line[] {
  const lines: Line[] = [];
  const push = (text: string, role: Role) => lines.push([{ text, role }]);
  const full = p.fixed && ((p.capacity > 0 && p.used >= p.capacity) || p.overBy > 0);
  const role = full ? "warn" : "accent";
  lines.push([
    { text: `POOL ${p.pool}  [${utilizationBar(p.utilization)}]  ${p.use}`, role },
    ...(p.overBy > 0 ? [{ text: ` · over by ${p.overBy}`, role: "bad" } as const] : []),
    { text: `${p.fixed ? ` (held ${p.heldWeight}, offered ${p.offeredWeight}, free ${p.free})` : ""} · queue ${p.queue.length} · paused ${p.paused.length}`, role },
  ]);
  if (p.autoNote) push(`  ${p.autoNote}`, "warn");
  for (const h of p.holders) {
    push(`  HELD   ${h.agent} (${h.requestId.slice(0, 14)}) · ${holderMeta(h)} · age ${fmtDuration(h.heldMs)}${weightText(h)}`, "good");
    push(`         reason: ${h.reason}`, "dim");
    if (h.running) push(`         ${h.running}`, "dim");
    if (h.aboveForecast) push(`         ${h.aboveForecast}`, "warn");
    if (h.lowered) push(`         ${h.lowered}`, "warn");
  }
  for (const o of p.offers) {
    const window = o.claimInMs >= 0 ? `claim within ${fmtDuration(o.claimInMs)}` : "claim window elapsed (pause pending)";
    push(`  OFFER  ${o.agent} (${o.requestId.slice(0, 14)}) · ${window} · expires ${fmtClock(o.expiresAt)}${weightText(o)}`, "warn");
    push(`         reason: ${o.reason}`, "dim");
  }
  for (const q of p.queue) {
    // The start comes before the texts of any length, which are cut at the width.
    push(`  QUEUE  #${q.position}  ${q.start ? `${q.start} · ` : ""}${q.agent}${weightText(q)} — ${q.reason} (waiting ${fmtDuration(q.waitMs)})`, "base");
    if (q.waitsFor) push(`         ${q.waitsFor}`, "dim");
    if (q.expected) push(`         ${q.expected}`, "dim");
  }
  for (const q of p.paused) {
    push(`  PAUSED ${q.agent}${weightText(q)} — ${q.reason} (paused ${fmtDuration(q.pausedMs)} · rejoin required)`, "bad");
  }
  return lines;
}

function headerLines(view: DashboardView, width: number): Line[] {
  const lines: Line[] = [];
  const push = (text: string, role: Role) => lines.push([{ text, role }]);
  const state = STATE[view.state];

  const title: Line = [
    { text: "load-lock dashboard   ", role: "base" },
    { text: state.label, role: state.role },
  ];
  if (view.staleMs !== undefined) title.push({ text: `   last update ${fmtDuration(view.staleMs)} ago`, role: "warn" });
  else if (view.hasStatus) title.push({ text: `   synced ${fmtDuration(Math.max(0, view.now - view.lastSyncAt))} ago`, role: "dim" });
  lines.push(title);

  if (view.state !== "live") push(state.text, state.role);
  if (view.state === "down" && view.problem) {
    for (const row of wrap(view.problem, width - 2)) push(`  ${row}`, "dim");
  }
  if (view.daemon) {
    const d = view.daemon;
    push(
      `daemon pid ${d.pid} · uptime ${fmtDuration(d.uptimeMs)} · config v${d.configVersion} · protocol v${d.protocolVersion}` +
        (d.daemonVersion ? ` · daemon v${d.daemonVersion}` : "") +
        ` · events through #${view.latestEventId}`,
      "dim",
    );
  }
  for (const note of [view.daemonRestartNote, view.versionSkewNote, view.installDriftNote]) {
    if (note) push(`note: ${note}`, "warn");
  }
  return lines;
}

function machineLines(m: NonNullable<DashboardView["machine"]>): Line[] {
  const cg = m.cgroupCpus !== undefined ? ` · cgroup ${m.cgroupVersion ?? ""} quota ${Number(m.cgroupCpus.toFixed(2))} CPU` : "";
  return [
    [
      {
        text: `MACHINE  ${m.logicalCores} cores (effective ${m.effectiveCores}${cg}) · load ${m.loadavg.map((n) => n.toFixed(2)).join(" ")} = ${m.loadPerEffectiveCore.toFixed(2)}/core · mem ${fmtBytes(m.memTotalBytes)} total, ${fmtBytes(m.memAvailableBytes)} avail (limit ${fmtBytes(m.memEffectiveLimitBytes)})`,
        role: "accent",
      },
    ],
    [{ text: `         pressure: cpu ${m.loadPressure}, mem ${m.memPressure} — ${m.note}`, role: "dim" }],
    ...(m.suggestion ? [[{ text: `         suggestion: ${m.suggestion}`, role: "dim" } as const]] : []),
  ];
}

const BLANK: Line = [{ text: "", role: "base" }];

function dataLines(view: DashboardView): Line[] {
  const lines: Line[] = view.machine ? machineLines(view.machine) : [];
  if (view.hasStatus) {
    lines.push(BLANK);
    if (!view.pools.length) lines.push([{ text: "no pools configured", role: "dim" }]);
    for (const p of view.pools) lines.push(...poolLines(p));
    lines.push(BLANK, [{ text: "EVENTS (newest first)", role: "accent" }]);
    if (!view.events.length) lines.push([{ text: "  (no events yet)", role: "dim" }]);
    for (const e of view.events.slice(0, 12)) lines.push([{ text: `  #${e.id} ${fmtClock(e.ts)}  ${e.text}`, role: "base" }]);
  }
  if (view.staleMs === undefined) return lines;
  return lines.map((line) => line.map(({ text }) => ({ text, role: "dim" })));
}

/**
 * Render one full frame of at most `width` columns and `height` rows. `hints`
 * are the footer: a frame with more rows says how many are cut, and keeps the
 * first hint.
 */
export function renderFrame(view: DashboardView, width = 100, height = Infinity, hints: string[] = []): Line[] {
  const W = Math.max(40, Math.min(width, 240));
  const H = Math.max(1, height);
  const body = [...headerLines(view, W), ...dataLines(view)].map((line) => fit(line, W));
  const footer = hints.map((text): Line => fit([{ text, role: "dim" }], W));
  if (footer.length && body.length + 1 + footer.length <= H) return [...body, BLANK, ...footer];

  const kept = H > 2 ? footer.slice(0, 1) : [];
  if (body.length + kept.length <= H) return [...body, ...kept];
  if (H === 1) return body.slice(0, 1);
  const shown = body.slice(0, H - 1 - kept.length);
  return [...shown, [{ text: `… ${body.length - shown.length} more`, role: "warn" }], ...kept];
}
