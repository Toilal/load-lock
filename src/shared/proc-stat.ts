/** Linux process facts, read from `/proc/<pid>/stat`. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ProcStat {
  comm: string;
  /** One letter: `Z` or `X` for a process that exited. */
  state: string;
  ppid: number;
  pgid: number;
  threads: number;
  /** Clock ticks since boot, as written. */
  startTime: string;
}

/** Null when the process is gone, or without a /proc. */
export function procStat(pid: number | string, procRoot = "/proc"): ProcStat | null {
  let stat: string;
  try {
    stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
  } catch {
    return null;
  }
  // comm is parenthesized and may itself contain spaces or parens.
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  // From field 3 on.
  const fields = stat.slice(close + 2).split(" ");
  return {
    comm: stat.slice(open + 1, close),
    state: fields[0],
    ppid: Number(fields[1]),
    pgid: Number(fields[2]),
    threads: Number(fields[17]),
    startTime: fields[19],
  };
}

/**
 * Whether a process of /proc exited but was never reaped, which a container's
 * init may leave for good. With threads left, only the main one has exited.
 */
export function hasExited({ state, threads }: ProcStat): boolean {
  return (state === "Z" || state === "X") && threads <= 1;
}

/** Whether a process of /proc satisfies `test`; null without a /proc. */
export function someProcess(test: (stat: ProcStat) => boolean): boolean | null {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return null;
  }
  return names.some((name) => {
    const stat = /^\d+$/.test(name) ? procStat(name) : null;
    return stat !== null && test(stat);
  });
}
