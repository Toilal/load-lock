/** Whether the machine runs short of CPU, from the figures that each system gives. */
import { readFileSync } from "node:fs";
import os from "node:os";

/** What was seen since the reading before. */
export interface CpuFigure {
  /** `between` is neither: what was decided stands. */
  state: "short" | "enough" | "between";
  /** How many processors were busy on average, among `cores`. */
  busyCores: number;
  cores: number;
}

export interface CpuReader {
  /** Undefined for the first reading, and from a system that gives no figure. */
  read(): CpuFigure | undefined;
  /** The next reading is then a first one. */
  reset(): void;
}

/** Time that the processors spent, in any unit. */
interface Spent {
  busy: number;
  total: number;
  cores: number;
}

const FULL = 0.9;
const NOT_FULL = 0.8;

const spanOf = (from: Spent, to: Spent) => {
  const total = to.total - from.total;
  return total > 0 ? { share: Math.min(1, Math.max(0, (to.busy - from.busy) / total)), cores: to.cores } : undefined;
};

/** Work waits for a processor this share of the time: see docs/OPERATIONS.md for the measures it comes from. */
const WAITING = 0.1;

export interface LinuxCpuSources {
  pressure?: string;
  stat?: string;
  status?: string;
  now?: () => number;
}

/**
 * The pressure of the kernel, while the processors that this process may run on are busy: some work waits on an idle
 * machine too, as the threads that one program wakes together.
 */
export class LinuxCpu implements CpuReader {
  private last: (Spent & { at: number; waitedMs: number }) | undefined;
  private readonly sources: Required<LinuxCpuSources>;

  constructor(sources: LinuxCpuSources = {}) {
    this.sources = { pressure: "/proc/pressure/cpu", stat: "/proc/stat", status: "/proc/self/status", now: () => performance.now(), ...sources };
  }

  read(): CpuFigure | undefined {
    const from = this.last;
    const to = (this.last = this.sample());
    const span = from && to && spanOf(from, to);
    if (!from || !to || !span) return undefined;
    const waiting = (to.waitedMs - from.waitedMs) / Math.max(1, to.at - from.at);
    const state = waiting >= WAITING && span.share >= FULL ? "short" : waiting < WAITING / 2 || span.share < NOT_FULL ? "enough" : "between";
    return { state, busyCores: span.share * span.cores, cores: span.cores };
  }

  reset(): void {
    this.last = undefined;
  }

  private sample() {
    try {
      const { pressure, stat, status, now } = this.sources;
      const waited = /^some .*\btotal=(\d+)/m.exec(readFileSync(pressure, "utf8"))?.[1];
      const allowed = cpuList(/^Cpus_allowed_list:\s*(\S+)$/m.exec(readFileSync(status, "utf8"))?.[1]);
      const spent: Spent = { busy: 0, total: 0, cores: 0 };
      for (const [, cpu, fields] of readFileSync(stat, "utf8").matchAll(/^cpu(\d+) +(.*)$/gm)) {
        if (!allowed(Number(cpu))) continue;
        // The guest times that follow the first eight are part of the user ones.
        const ticks = fields.split(" ").map(Number).slice(0, 8);
        const [user, nice, system] = ticks;
        spent.busy += user + nice + system;
        spent.total += ticks.reduce((sum, n) => sum + n, 0);
        spent.cores++;
      }
      return waited === undefined || spent.cores === 0 ? undefined : { ...spent, at: now(), waitedMs: Number(waited) / 1000 };
    } catch {
      return undefined;
    }
  }
}

/** Whether a CPU is in a list such as `0-3,8`; each is, without a list. */
function cpuList(list: string | undefined): (cpu: number) => boolean {
  const ranges = list?.split(",").map((range) => range.split("-").map(Number));
  return (cpu) => !ranges || ranges.some(([first, last = first]) => cpu >= first && cpu <= last);
}

type System = Pick<typeof os, "cpus" | "loadavg">;

const timesOf = (system: System): Spent =>
  system.cpus().reduce(
    ({ busy, total, cores }, { times: { user, nice, sys, idle, irq } }) => ({ busy: busy + user + nice + sys, total: total + user + nice + sys + irq + idle, cores: cores + 1 }),
    { busy: 0, total: 0, cores: 0 },
  );

/** What the use of the processors, 0 to 1, and the load for each of them tell of a system without a figure of its own. */
class BusyCpu implements CpuReader {
  private last: Spent | undefined;

  constructor(
    private readonly stateOf: (use: number, loadPerCore: number) => CpuFigure["state"],
    private readonly system: System,
  ) {}

  read(): CpuFigure | undefined {
    const from = this.last;
    const to = (this.last = timesOf(this.system));
    const span = from && spanOf(from, to);
    if (!span) return undefined;
    return { state: this.stateOf(span.share, this.system.loadavg()[0] / span.cores), busyCores: span.share * span.cores, cores: span.cores };
  }

  reset(): void {
    this.last = undefined;
  }
}

/** The load is an average over a minute: the use tells that the processors are still busy. */
export const macCpu = (system: System = os): CpuReader =>
  new BusyCpu((use, load) => (load >= 1.25 && use >= FULL ? "short" : load < 1.05 || use < NOT_FULL ? "enough" : "between"), system);

export const windowsCpu = (system: System = os): CpuReader => new BusyCpu((use) => (use >= 0.95 ? "short" : use < NOT_FULL ? "enough" : "between"), system);

export function cpuReader(platform: NodeJS.Platform = process.platform): CpuReader {
  if (platform === "linux") return new LinuxCpu();
  return platform === "darwin" ? macCpu() : windowsCpu();
}
