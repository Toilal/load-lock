/**
 * The processes of the machine as the footprints need them, one reader per system: `/proc` on Linux, `ps` on
 * macOS, and the process list of WMI, through PowerShell, on Windows.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryKind } from "../shared/protocol.js";
import { JOB_MARK_ENV } from "../shared/job-mark.js";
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
  /** In bytes; absent from a reader that has a `memoryOf`. */
  memory?: number;
}

export interface ProcessReader {
  memory: MemoryKind;
  /** The share of the time that the samples may take, `memoryOf` left out. */
  share: number;
  /** May leave out a process that the last reading gave and that is not `inJob`, unless `afresh`. */
  read(inJob: (pid: number) => boolean, afresh: boolean): Promise<JobProcess[]>;
  /** One process, read again. */
  again?(pid: number): JobProcess | null;
  markOf?(pid: number): string | undefined;
  /** The memory of the processes of one job together, in bytes; without it, that of each is added up. */
  memoryOf?(processes: JobProcess[]): number;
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
/** The two together stay under 1% of a core, the messages to the daemon included. */
const LISTING_SHARE = 0.004;
const MEMORY_SHARE = 0.002;
/** The time for memory that each job lets be spent ahead. */
const MEMORY_AHEAD_MS = 40;
/** The proportional memory of a process is not read again before. */
const PROPORTIONAL_FOR_MS = 2_000;

/** Where `/proc` is read, for tests to plant processes. */
export interface ProcSources {
  procRoot?: string;
  now?: () => number;
  readStat?: (pid: number) => ProcStat | null;
}

/** What is known of the memory of a process from one sample to the next. */
interface Known {
  start: number;
  firstSeen: number;
  /** Its part of the pages it shares, when it was last read. */
  sharedBytes?: number;
  readAt?: number;
}

export class ProcReader implements ProcessReader {
  readonly memory: MemoryKind;
  readonly share = LISTING_SHARE;
  private readonly procRoot: string;
  private readonly now: () => number;
  private readonly readStat: (pid: number) => ProcStat | null;
  private listed = new Set<string>();
  private readonly pageBytes: number;
  private known = new Map<number, Known>();
  private memoryCreditMs = MEMORY_AHEAD_MS;
  private creditedAt: number;
  private memorySpentMs = 0;

  constructor({ procRoot = "/proc", now = () => performance.now(), readStat = (pid) => procStat(pid, procRoot) }: ProcSources = {}) {
    this.procRoot = procRoot;
    this.now = now;
    this.readStat = readStat;
    this.creditedAt = now();
    this.pageBytes = pageBytesOf(this.file("self", "auxv"));
    this.memory = this.file("self", "smaps_rollup") === undefined ? "rss" : "pss";
  }

  async read(inJob: (pid: number) => boolean, afresh: boolean): Promise<JobProcess[]> {
    const pids = processIds(this.procRoot);
    if (!pids) throw new Error(`${this.procRoot} cannot be read`);
    const others = afresh ? new Set<string>() : this.listed;
    this.listed = new Set(pids);
    for (const pid of this.known.keys()) if (!this.listed.has(String(pid))) this.known.delete(pid);
    if (afresh) this.memoryCreditMs = MEMORY_AHEAD_MS;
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
    return spent === undefined ? undefined : spent - this.memorySpentMs;
  }

  /**
   * The proportional memory is what each process shares with nobody, read each time, and its part of the pages it
   * shares, which takes milliseconds to read for a large process: that is read as often as the time allowed lets
   * it be, new processes first. The part of a process read before others came is too large, as they now share the
   * same pages: it is not added to theirs. A process forked from another counts for what it has beyond it: its
   * memory looks its own, and is that of its parent until it writes to it. A peak is rather seen late than made up.
   */
  memoryOf(processes: JobProcess[]): number {
    const at = this.now();
    this.memoryCreditMs = Math.min(MEMORY_AHEAD_MS, this.memoryCreditMs + (at - this.creditedAt) * MEMORY_SHARE);
    this.creditedAt = at;
    const all = processes.map((process) => ({ ...process, own: this.ownBytes(process.pid) }));
    const ownOf = new Map(all.map(({ pid, own }) => [pid, own]));
    const isFork = ({ forked, ppid }: JobProcess) => forked === true && ownOf.has(ppid);
    const present = all.filter((p) => !isFork(p)).map(({ pid, start, own }) => ({ pid, own, known: this.knownOf(pid, start, at) }));
    const due = present.filter(({ known: { readAt } }) => readAt === undefined || at - readAt >= PROPORTIONAL_FOR_MS);
    due.sort((a, b) => (a.known.readAt ?? -1) - (b.known.readAt ?? -1) || b.own - a.own);
    for (const { pid, known } of due) {
      if (this.memoryCreditMs <= 0) break;
      const sharedBytes = this.sharedBytes(pid);
      if (sharedBytes !== undefined) Object.assign(known, { sharedBytes, readAt: at });
    }
    const lastCame = Math.max(...present.map(({ known }) => known.firstSeen));
    let [sharedBefore, sharedSince] = [0, 0];
    let own = all.filter(isFork).reduce((total, fork) => total + Math.max(0, fork.own - ownOf.get(fork.ppid)!), 0);
    for (const each of present) {
      own += each.own;
      const { sharedBytes = 0, readAt = 0 } = each.known;
      if (readAt < lastCame) sharedBefore += sharedBytes;
      else sharedSince += sharedBytes;
    }
    return own + Math.max(sharedBefore, sharedSince);
  }

  close(): void {
    this.listed.clear();
    this.known.clear();
  }

  /** Undefined from a kernel that does not count it. */
  private threadMs(): number | undefined {
    const nanoseconds = parseInt(this.file("thread-self", "schedstat") ?? "", 10);
    return Number.isNaN(nanoseconds) ? undefined : nanoseconds / 1e6;
  }

  private knownOf(pid: number, start: number, at: number): Known {
    let known = this.known.get(pid);
    if (known?.start !== start) this.known.set(pid, (known = { start, firstSeen: at }));
    return known;
  }

  /** Resident memory backed by no file and not shared on purpose. */
  private ownBytes(pid: number): number {
    const [, resident, shared] = (this.file(pid, "statm") ?? "").split(" ").map(Number);
    return resident >= shared ? (resident - shared) * this.pageBytes : 0;
  }

  /** Its part of the pages it shares: its proportional memory without its own, both of one moment as it may be growing. */
  private sharedBytes(pid: number): number | undefined {
    const before = this.threadMs() ?? performance.now();
    const rollup = this.file(pid, "smaps_rollup");
    const shared = rollup === undefined ? kibIn(this.file(pid, "status"), "VmRSS", "RssAnon") : kibIn(rollup, "Pss", "Anonymous");
    const spent = (this.threadMs() ?? performance.now()) - before;
    this.memoryCreditMs -= spent;
    this.memorySpentMs += spent;
    return shared === undefined ? undefined : Math.max(0, shared) * 1024;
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

/** The amount named `whole` without the one named `part`. */
function kibIn(text: string | undefined, whole: string, part: string): number | undefined {
  const amount = (name: string) => Number(new RegExp(`^${name}:\\s*(\\d+) kB$`, "m").exec(text ?? "")?.[1]);
  const kib = amount(whole) - amount(part);
  return Number.isNaN(kib) ? undefined : kib;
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

  read(): Promise<JobProcess[]> {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
      const args = ["-A", "-o", "pid=,ppid=,pgid=,rss=,time=,lstart="];
      execFile("ps", args, { env, timeout: READ_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
        const processes = err ? [] : parsePs(stdout);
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
