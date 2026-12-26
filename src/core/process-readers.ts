/**
 * The processes of the machine as the footprints need them, one reader per system: `/proc` on Linux, `ps` on
 * macOS, and the process list of WMI, through PowerShell, on Windows.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryKind } from "../shared/protocol.js";
import { JOB_MARK_ENV } from "../shared/job-mark.js";
import { ProportionalMemory } from "./proportional-memory.js";
import { processIds, procStat, type ProcStat } from "../shared/proc-stat.js";

export interface JobProcess {
  pid: number;
  ppid: number;
  /** Absent where the system has no process groups. */
  pgid?: number;
  /** When it started, in the unit of the reader: with the pid, what tells a process from another. */
  start: number;
  /** CPU time. */
  ownMs: number;
  /** That of the children it waited for, and of those they waited for; 0 where the system does not give it. */
  reapedMs: number;
  /** Forked, and still running the program of its parent, where the reader tells. */
  forked?: boolean;
  /** What the processes forked from one another that still run the same program have in common, where the reader tells. */
  program?: string;
  /** In bytes; absent from a reader that has a `memoryOfJob`. */
  memory?: number;
}

export interface ProcessReader {
  memory: MemoryKind;
  /** The share of the time that the samples may take, `memoryOfJob` left out. */
  share: number;
  /** Whether each reading gives every process of the machine. */
  listsAll?: boolean;
  /** May leave out a process that the last reading gave and that is not `inJob`, unless `afresh`. */
  read(inJob: (pid: number) => boolean, afresh: boolean): Promise<JobProcess[]>;
  /** One process, read again. */
  again?(pid: number): JobProcess | null;
  markOf?(pid: number): string | undefined;
  /** For a job to be followed, what gives the memory of its processes together, in bytes; without it, that of each is added up. */
  memoryOfJob?(): (processes: JobProcess[]) => number;
  /** What the readings took so far, to be held to `share`; without it, or undefined, the time that a sample takes. */
  spentMs?(): number | undefined;
  /** Frees what is kept from one reading to the next. */
  close?(): void;
}

/** The time that a reading may take before it is given up. */
const READ_TIMEOUT_MS = 10_000;

export const footprintSupported = (platform: NodeJS.Platform = process.platform): boolean => platform in READERS;

export function processReader(platform: NodeJS.Platform = process.platform): ProcessReader {
  const make = READERS[platform];
  if (!make) throw new Error(`no reader of processes for ${platform}`);
  return make();
}

const READERS: Partial<Record<NodeJS.Platform, () => ProcessReader>> = {
  linux: () => new ProcReader(),
  darwin: () => new PsReader(),
  win32: () => new PowerShellReader(),
};

// --------------------------------------------------------------------- Linux

/** `/proc` counts the CPU time in ticks of 10 ms, whatever the kernel's own. */
const MS_PER_TICK = 10;
/** With that of proportional-memory.ts, under 1% of a core, the messages to the daemon included. */
const LISTING_SHARE = 0.002;

/** Where `/proc` is read, for tests to plant processes. */
export interface ProcSources {
  procRoot?: string;
  now?: () => number;
  readStat?: (pid: number) => ProcStat | null;
}

export class ProcReader implements ProcessReader {
  readonly memory: MemoryKind;
  readonly share = LISTING_SHARE;
  private readonly procRoot: string;
  private readonly readStat: (pid: number) => ProcStat | null;
  private listed = new Set<string>();
  private readonly proportional: ProportionalMemory;

  constructor({ procRoot = "/proc", now = () => performance.now(), readStat = (pid) => procStat(pid, procRoot) }: ProcSources = {}) {
    this.procRoot = procRoot;
    this.readStat = readStat;
    const file = (pid: number, name: string) => this.file(pid, name);
    this.proportional = new ProportionalMemory({ file, now, threadMs: () => this.threadMs() ?? performance.now(), pageBytes: pageBytesOf(this.file("self", "auxv")) });
    this.memory = this.file("self", "smaps_rollup") === undefined ? "rss" : "pss";
  }

  async read(inJob: (pid: number) => boolean, afresh: boolean): Promise<JobProcess[]> {
    const pids = processIds(this.procRoot);
    if (!pids) throw new Error(`${this.procRoot} cannot be read`);
    const others = afresh ? new Set<string>() : this.listed;
    this.listed = new Set(pids);
    if (afresh) this.proportional.jobStarted();
    return pids.flatMap((name) => (others.has(name) && !inJob(Number(name)) ? [] : (this.again(Number(name)) ?? [])));
  }

  again(pid: number): JobProcess | null {
    const stat = this.readStat(pid);
    return (
      stat && {
        pid,
        ppid: stat.ppid,
        pgid: stat.pgid,
        start: Number(stat.startTime),
        ownMs: stat.ownTicks * MS_PER_TICK,
        reapedMs: stat.reapedTicks * MS_PER_TICK,
        forked: stat.forked,
        program: stat.program,
      }
    );
  }

  markOf(pid: number): string | undefined {
    const prefix = `${JOB_MARK_ENV}=`;
    const environment = this.file(pid, "environ");
    // Empty while the process replaces its program: the next reading gives it again.
    if (environment === "") this.listed.delete(String(pid));
    return environment
      ?.split("\0")
      .find((variable) => variable.startsWith(prefix))
      ?.slice(prefix.length);
  }

  spentMs(): number | undefined {
    const spent = this.threadMs();
    return spent === undefined ? undefined : spent - this.proportional.spentMs;
  }

  memoryOfJob(): (processes: JobProcess[]) => number {
    return this.proportional.ofJob();
  }

  close(): void {
    this.listed.clear();
  }

  /** Undefined from a kernel that does not count it. */
  private threadMs(): number | undefined {
    const nanoseconds = parseInt(this.file("thread-self", "schedstat") ?? "", 10);
    return Number.isNaN(nanoseconds) ? undefined : nanoseconds / 1e6;
  }

  /** Undefined when the process is gone, or is another user's. */
  private file(pid: number | string, name: string): string | undefined {
    try {
      return readFileSync(join(this.procRoot, String(pid), name), "latin1");
    } catch {
      return undefined;
    }
  }
}

/** From the auxiliary vector of a process, pairs of 64-bit words, where 6 is the key of the page size. */
function pageBytesOf(auxv = ""): number {
  const words = Buffer.from(auxv, "latin1");
  for (let i = 0; i + 16 <= words.length; i += 16) if (words.readUInt32LE(i) === 6) return words.readUInt32LE(i + 8);
  return 4096;
}

// --------------------------------------------------------------------- macOS

/** What the readings of the other systems may take: each lists every process of the machine. */
const FULL_LISTING_SHARE = 0.05;

export class PsReader implements ProcessReader {
  readonly memory = "rss";
  readonly share = FULL_LISTING_SHARE;
  readonly listsAll = true;

  read(): Promise<JobProcess[]> {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
      const args = ["-A", "-o", "pid=,ppid=,pgid=,rss=,time=,lstart="];
      const ps = execFile("ps", args, { env, timeout: READ_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
        const processes = err ? [] : parsePs(stdout).filter(({ pid }) => pid !== ps.pid);
        if (processes.length) resolve(processes);
        else reject(new Error(`ps gave no process${err ? `: ${err.message.split("\n")[0]}` : ""}`));
      });
    });
  }
}

/** The output of `ps -A -o pid=,ppid=,pgid=,rss=,time=,lstart=`, in the C locale and in UTC. */
export function parsePs(output: string): JobProcess[] {
  return output.split("\n").flatMap((line) => {
    const [, pid, ppid, pgid, rss, time, started] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d:.-]+)\s+(\S.*?)\s*$/.exec(line) ?? [];
    const start = Date.parse(`${started} UTC`);
    if (!pid || Number.isNaN(start)) return [];
    return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), start, ownMs: cpuTimeMs(time), reapedMs: 0, memory: Number(rss) * 1024 }];
  });
}

/** `[[days-]hours:]minutes:seconds[.hundredths]`; macOS writes minutes beyond 59 rather than hours. */
function cpuTimeMs(time: string): number {
  const [clock, days = "0"] = time.split("-").reverse();
  const seconds = clock.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return Math.round((Number(days) * 86_400 + seconds) * 1000);
}

// ------------------------------------------------------------------- Windows

const END = "END";
/**
 * Answers each line it reads with the list of the processes, and ends with its input. It names no command: to find
 * the first one, PowerShell may look through all its modules for 20 s.
 */
const LISTING = `
$ErrorActionPreference = 'Stop'
$query = 'SELECT ProcessId, ParentProcessId, CreationDate, KernelModeTime, UserModeTime, PrivatePageCount FROM Win32_Process'
while ($null -ne [Console]::In.ReadLine()) {
  try {
    $lines = foreach ($p in ([wmisearcher]$query).Get()) {
      if ($p['CreationDate']) {
        $created = [Management.ManagementDateTimeConverter]::ToDateTime($p['CreationDate']).ToUniversalTime().Ticks
        '{0} {1} {2} {3} {4}' -f $p['ProcessId'], $p['ParentProcessId'], $created, ($p['KernelModeTime'] + $p['UserModeTime']), $p['PrivatePageCount']
      }
    }
    [Console]::Out.WriteLine(($lines -join "\`n") + "\`n${END}")
  } catch {
    [Console]::Out.WriteLine("FAILED $($_.Exception.Message -replace '\\s+', ' ')\`n${END}")
  }
}`;

/** One PowerShell for all the readings of a job: starting it costs far more than a reading. */
export class PowerShellReader implements ProcessReader {
  readonly memory = "private";
  readonly share = FULL_LISTING_SHARE;
  readonly listsAll = true;
  private shell: ChildProcess | undefined;
  private spent = 0;

  constructor(private readonly command = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")) {}

  async read(): Promise<JobProcess[]> {
    try {
      const started = this.shell !== undefined;
      const before = performance.now();
      const processes = parseWindowsList(await this.ask());
      if (started) this.spent += performance.now() - before;
      if (!processes.length) throw new Error("PowerShell gave no process");
      return processes;
    } catch (err) {
      this.close();
      throw err;
    }
  }

  /** The time of the readings, without that of starting PowerShell, which comes once. */
  spentMs(): number {
    return this.spent;
  }

  close(): void {
    this.shell?.kill("SIGKILL");
    this.shell = undefined;
  }

  private ask(): Promise<string> {
    return new Promise((resolve, reject) => {
      const shell = (this.shell ??= this.start());
      let output = "";
      const settle = (settled: () => void) => {
        clearTimeout(timer);
        shell.stdout!.removeAllListeners("data");
        shell.removeListener("exit", onExit).removeListener("error", onError);
        settled();
      };
      const onError = (err: Error) => settle(() => reject(new Error(`PowerShell did not start: ${err.message}`)));
      const onExit = () => settle(() => reject(new Error("PowerShell ended")));
      const timer = setTimeout(() => settle(() => reject(new Error(`PowerShell gave nothing in ${READ_TIMEOUT_MS / 1000} s`))), READ_TIMEOUT_MS);
      shell.once("error", onError).once("exit", onExit);
      shell.stdout!.on("data", (chunk: string) => {
        output += chunk;
        const end = new RegExp(`^${END}\\r?\\n`, "m").exec(output);
        if (end) settle(() => resolve(output.slice(0, end.index)));
      });
      shell.stdin!.write("\n");
    });
  }

  private start(): ChildProcess {
    const script = Buffer.from(LISTING, "utf16le").toString("base64");
    const shell = spawn(this.command, ["-NoProfile", "-NonInteractive", "-EncodedCommand", script], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    shell.stdout!.setEncoding("utf8");
    shell.once("exit", () => {
      if (this.shell === shell) this.shell = undefined;
    });
    // Without a listener, the failure to start and the write that follows it would end the thread.
    shell.on("error", () => {});
    shell.stdin!.on("error", () => {});
    return shell;
  }
}

/** Ticks of 100 ns, those of `CreationDate` beyond what a number holds exactly to the tick. */
const TICKS_PER_MS = 10_000;

/** Lines of `pid ppid creation-ticks cpu-ticks private-bytes`. */
export function parseWindowsList(output: string): JobProcess[] {
  const failure = /^FAILED (.*)$/m.exec(output);
  if (failure) throw new Error(`PowerShell cannot list the processes: ${failure[1].trim()}`);
  return output.split("\n").flatMap((line) => {
    const [, pid, ppid, created, cpu, memory] = /^(\d+) (\d+) (\d+) (\d+) (\d+)\s*$/.exec(line) ?? [];
    if (!pid) return [];
    return [{ pid: Number(pid), ppid: Number(ppid), start: Number(created) / TICKS_PER_MS, ownMs: Number(cpu) / TICKS_PER_MS, reapedMs: 0, memory: Number(memory) }];
  });
}
