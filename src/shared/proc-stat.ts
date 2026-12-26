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
  /** Forked, and still running the program of its parent. */
  forked: boolean;
  /**
   * Where its stack starts, which the kernel draws for each program that is run: the same for the processes forked
   * from one another that still run it. Absent for the processes of another user.
   */
  program?: string;
  /** Clock ticks since boot, as written. */
  startTime: string;
  /** CPU time, in clock ticks. */
  ownTicks: number;
  /** That of the children it reaped, and of those they reaped. */
  reapedTicks: number;
}

const PF_FORKNOEXEC = 0x40;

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
    forked: (Number(fields[6]) & PF_FORKNOEXEC) !== 0,
    program: Number(fields[25]) ? fields[25] : undefined,
    startTime: fields[19],
    ownTicks: Number(fields[11]) + Number(fields[12]),
    reapedTicks: Number(fields[13]) + Number(fields[14]),
  };
}

/**
 * Whether a process of /proc exited but was never reaped, which a container's
 * init may leave for good. With threads left, only the main one has exited.
 */
export function hasExited({ state, threads }: ProcStat): boolean {
  return (state === "Z" || state === "X") && threads <= 1;
}

/** Null without a /proc. */
export function processIds(procRoot = "/proc"): string[] | null {
  try {
    return readdirSync(procRoot).filter((name) => /^\d+$/.test(name));
  } catch {
    return null;
  }
}

/** Whether a process of /proc satisfies `test`; null without a /proc. */
export function someProcess(test: (stat: ProcStat) => boolean): boolean | null {
  return (
    processIds()?.some((pid) => {
      const stat = procStat(pid);
      return stat !== null && test(stat);
    }) ?? null
  );
}
