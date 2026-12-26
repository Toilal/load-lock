/**
 * The proportional memory of the processes of a job on Linux: each page they share counts once among them.
 *
 * `smaps_rollup` gives it, in milliseconds for a large process. It is read as often as the time allowed lets it be,
 * and in between the memory follows what `statm`, which costs nothing, says that each process gained. What is not
 * known is left out: a peak is rather seen late than made up.
 */
import type { JobProcess } from "./process-readers.js";

/** The part of a core that the readings of `smaps_rollup` may take, and the time that each job lets be spent ahead. */
const SHARE = 0.001;
const AHEAD_MS = 40;
/** What was read is not read again before, unless processes came, for which half of that time is kept. */
const FRESH_FOR_MS = 2_000;
/** The same for a process alone, when its resident files did not change and no process came to share them: `statm` tells the rest. */
const ALONE_FRESH_FOR_MS = 20_000;

export interface MemorySources {
  /** A file of a process; undefined when it cannot be read. */
  file: (pid: number, name: string) => string | undefined;
  now: () => number;
  /** The CPU time of the thread. */
  threadMs: () => number;
  pageBytes: number;
}

interface Member {
  pid: number;
  ppid: number;
  /** Resident memory backed by no file, shared or not with the process it was forked from. */
  own: number;
  /** The rest of its resident memory. */
  file: number;
  /** Its part of what the family holds: what the kernel gave it, and what it gained since. */
  part: number;
  /** It came since the family was read: its part is what it has beyond all that the others hold. */
  isBeyond: boolean;
}

/**
 * The processes forked from one another that still run the same program: each shows as its own the memory they share.
 * They hold together at least the sum of their parts, or what one of them has, and what those that came since have beyond.
 */
interface Family {
  members: Map<string, Member>;
  lastCame: number;
  readAt: number;
  /** The `file` of its members then, added up. */
  fileRead: number;
  /** Its part of the pages of files. */
  shared: number;
  /** What it maps of files, at least, when the kernel does not divide it: another user's processes. */
  undivided: number;
}

export class ProportionalMemory {
  /** What the readings of `smaps_rollup` took so far. */
  spentMs = 0;
  private creditMs = AHEAD_MS;
  private creditedAt: number;

  constructor(private readonly sources: MemorySources) {
    this.creditedAt = sources.now();
  }

  jobStarted(): void {
    this.creditMs = AHEAD_MS;
  }

  /** The memory of the processes of one job together, in bytes, from one sample to the next. */
  ofJob(): (processes: JobProcess[]) => number {
    let families = new Map<string, Family>();
    return (processes) => {
      families = this.follow(families, processes);
      return this.sum([...families.values()]);
    };
  }

  private follow(before: Map<string, Family>, processes: JobProcess[]): Map<string, Family> {
    const at = this.sources.now();
    const families = new Map<string, Family>();
    const programs = programsOf(processes);
    for (const process of processes) {
      const resident = this.resident(process.pid);
      // One that ended and was not waited for has no memory left.
      if (!resident) continue;
      const program = programs(process);
      const known = before.get(program);
      let family = families.get(program);
      if (!family) families.set(program, (family = { lastCame: at, readAt: -Infinity, fileRead: 0, shared: 0, undivided: 0, ...known, members: new Map() }));
      const id = `${process.pid}:${process.start}`;
      const member = known?.members.get(id);
      if (!member) family.lastCame = at;
      const part = member ? Math.max(0, member.part + resident.own - member.own) : 0;
      family.members.set(id, { pid: process.pid, ppid: process.ppid, ...resident, part, isBeyond: member?.isBeyond ?? true });
    }
    for (const [program, { members }] of families) {
      const known = before.get(program)?.members;
      const came = [...members].flatMap(([id, member]) => (known?.has(id) ? [] : [member]));
      for (const member of came) member.part = Math.max(0, member.own - highestAtFork(member, [...(known?.values() ?? [])], [...members.values()]));
      if (known && members.size > 1) continue;
      const pids = new Set([...members.values()].map(({ pid }) => pid));
      const first = [...members.values()].filter(({ ppid }) => !pids.has(ppid)).reduce<Member | undefined>((most, member) => (most && most.own >= member.own ? most : member), undefined);
      if (first) Object.assign(first, { part: first.own, isBeyond: false });
    }
    return families;
  }

  private sum(families: Family[]): number {
    const at = this.sources.now();
    this.creditMs = Math.min(AHEAD_MS, this.creditMs + (at - this.creditedAt) * SHARE);
    this.creditedAt = at;
    const lastCame = Math.max(...families.map((family) => family.lastCame));
    const isNew = ({ readAt, lastCame }: Family) => readAt < lastCame;
    const due = families.filter((family) => isNew(family) || at - family.readAt >= freshForMs(family, lastCame));
    due.sort((a, b) => Number(isNew(b)) - Number(isNew(a)) || (a.readAt === b.readAt ? heldBy(b) - heldBy(a) : a.readAt - b.readAt));
    for (const family of due) if (this.creditMs > (isNew(family) ? 0 : AHEAD_MS / 2)) this.read(family, at);

    // The part of the files of a family read before another came is too large, as they now share them: it is not added to theirs.
    let [bytes, sharedBefore, sharedSince, undivided] = [0, 0, 0, 0];
    for (const family of families) {
      bytes += heldBy(family);
      undivided = Math.max(undivided, family.undivided);
      if (family.readAt < lastCame) sharedBefore += family.shared;
      else sharedSince += family.shared;
    }
    return bytes + Math.max(sharedBefore, sharedSince, undivided);
  }

  private read(family: Family, at: number): void {
    const before = this.sources.threadMs();
    const read = [...family.members.values()].map((member) => ({ member, rollup: this.sources.file(member.pid, "smaps_rollup") }));
    const spent = this.sources.threadMs() - before;
    this.creditMs -= spent;
    this.spentMs += spent;
    Object.assign(family, { readAt: at, fileRead: fileOf(family) });
    if (read.every(({ rollup }) => !rollup)) {
      family.undivided = Math.max(...read.map(({ member }) => this.resident(member.pid)?.file ?? 0));
      return;
    }
    Object.assign(family, { shared: 0, undivided: 0 });
    for (const { member, rollup } of read) {
      const memory = proportional(rollup);
      // About to replace its program, it still runs in the memory of its parent itself, which is then given twice.
      const isParents = memory && rollup === read.find((other) => other.member.pid === member.ppid)?.rollup;
      // One that the kernel protects keeps what it has beyond the others: the rest may be in what was read of them.
      if (isParents || (!memory && !(member.isBeyond && this.resident(member.pid)))) member.part = 0;
      if (!memory || isParents) continue;
      family.shared += Math.max(0, memory.whole - memory.ownPart);
      Object.assign(member, { own: memory.own, part: read.length === 1 ? memory.own : memory.ownPart, isBeyond: false });
    }
  }

  private resident(pid: number): { own: number; file: number } | undefined {
    const [, resident, file] = (this.sources.file(pid, "statm") ?? "").split(" ").map((pages) => Number(pages) * this.sources.pageBytes);
    return resident > 0 ? { own: Math.max(0, resident - file), file } : undefined;
  }
}

/** In bytes, `whole` and `ownPart` proportional. All are of one moment, as the process may be growing. */
function proportional(rollup = ""): { whole: number; own: number; ownPart: number } | undefined {
  const amount = (name: string) => {
    const kib = new RegExp(`^${name}:\\s*(\\d+) kB$`, "m").exec(rollup)?.[1];
    return kib === undefined ? undefined : Number(kib) * 1024;
  };
  const [whole, own] = [amount("Pss"), amount("Anonymous")];
  if (whole === undefined || own === undefined) return undefined;
  return { whole, own, ownPart: amount("Pss_Anon") ?? Math.min(own, whole) };
}

const fileOf = ({ members }: Family) => [...members.values()].reduce((total, { file }) => total + file, 0);

function freshForMs(family: Family, lastCame: number): number {
  const isSame = Math.abs(fileOf(family) - family.fileRead) <= family.fileRead / 20;
  return family.members.size === 1 && isSame && family.readAt >= lastCame ? ALONE_FRESH_FOR_MS : FRESH_FOR_MS;
}

/**
 * The most that the process it was forked from can have had: all that a process shares with others of its family was
 * there. Without a trace of that one, what any other had; without any, nothing tells what it does not share.
 */
function highestAtFork({ ppid }: Member, earlier: Member[], members: Member[]): number {
  const isParent = ({ pid }: Member) => pid === ppid;
  const parent = [...earlier, ...members].filter(isParent);
  const from = parent.length ? parent : earlier;
  return from.length ? Math.max(...from.map(({ own }) => own)) : Infinity;
}

function heldBy({ members }: Family): number {
  let [parts, most, beyond] = [0, 0, 0];
  for (const { own, part, isBeyond } of members.values()) {
    if (isBeyond) beyond += part;
    else {
      parts += part;
      most = Math.max(most, own);
    }
  }
  return Math.max(Math.max(parts, most) + beyond, ...[...members.values()].map(({ own }) => own));
}

/**
 * The run of a program that each process is of. The kernel does not tell it of another user's processes: a forked one
 * is then of that of its parent, and those whose parent is gone are of one together. So are those of a program that
 * several unforked processes have, each being the first of its run: the system does not draw the addresses.
 */
function programsOf(processes: JobProcess[]): (process: JobProcess) => string {
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const firsts = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { forked, program } of processes) if (!forked && program !== undefined) (firsts.has(program) ? ambiguous : firsts).add(program);
  const isTold = ({ program }: JobProcess) => program !== undefined && !ambiguous.has(program);
  return (process) => {
    let first = process;
    for (let parent; !isTold(first) && first.forked; first = parent) {
      parent = byPid.get(first.ppid);
      if (!parent || parent === first || parent.start > first.start) return "orphans";
    }
    return isTold(first) ? first.program! : `${first.pid}:${first.start}`;
  };
}
