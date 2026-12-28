/** What the daemon reads of the machine for the pools whose mode is "auto". */
import { readFileSync } from "node:fs";
import type { MachineFigures, Shortage, Unmeasured } from "./budget.js";
import { type CpuReader, cpuReader } from "./cpu-shortage.js";
import { machineSize, type MachineSources } from "./sysinfo.js";

/** From this share of the last 10 s in which all the work waited, in %: see docs/OPERATIONS.md for the measures it comes from. */
const STALLED: [Shortage, "memory" | "io", number][] = [
  ["memory", "memory", 5],
  ["disk", "io", 40],
];

export interface WatchSources {
  cpu?: CpuReader;
  /** The directory where the kernel of Linux tells the pressure. */
  pressure?: string;
  machine?: MachineSources;
}

export class MachineWatch {
  private readonly cpu: CpuReader;
  private cpuShort = false;
  private cpuLooks = 0;

  constructor(private readonly sources: WatchSources = {}) {
    this.cpu = sources.cpu ?? cpuReader();
  }

  /** To be called at regular times: the figure is that of the time since the call before. */
  sampleCpu(): void {
    this.cpuLooks++;
    const state = this.cpu.read()?.state;
    if (state && state !== "between") this.cpuShort = state === "short";
  }

  reset(): void {
    this.cpu.reset();
    this.cpuShort = false;
    this.cpuLooks = 0;
  }

  read(): MachineFigures | Unmeasured {
    const { effectiveCores, effectiveLimitBytes, leftBytes } = machineSize(this.sources.machine);
    if (leftBytes === undefined) return { unmeasured: "the system does not tell how much memory is available" };
    const short = STALLED.filter(([, file, limit]) => this.stalled(file) >= limit).map(([what]) => what);
    return { cores: effectiveCores, memoryBytes: effectiveLimitBytes, availableBytes: leftBytes, short: this.cpuShort ? ["CPU", ...short] : short, ...(this.cpuLooks < 2 && { cpuUnknown: true as const }) };
  }

  private stalled(file: string): number {
    try {
      return Number(/^full avg10=([\d.]+)/m.exec(readFileSync(`${this.sources.pressure ?? "/proc/pressure"}/${file}`, "utf8"))?.[1] ?? 0);
    } catch {
      return 0;
    }
  }
}
