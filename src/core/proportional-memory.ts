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
/** What was read is not read again before, unless processes came or went. */
const FRESH_FOR_MS = 2_000;

export interface MemorySources {
  /** A file of a process; undefined when it cannot be read. */
  file: (pid: number, name: string) => string | undefined;
  now: () => number;
  /** The CPU time of the thread. */
  threadMs: () => number;
  pageBytes: number;
}

interface Member extends JobProcess {
  /** Resident memory backed by no file, shared or not with the process it was forked from. */
  own: number;
}

/**
 * A process, with those forked from it that still run its program: they share the memory it had, which each of them
 * shows as its own, so that they are only read together.
 */
interface Family {
  first: Member;
  members: Member[];
  forked: boolean;
  known: Known;
}

/** What is known of a family from one sample to the next. */
interface Known {
  start: number;
  /** When the last of its members came. */
  lastCame: number;
  members: Set<string>;
  read?: Reading;
}

interface Reading {
  at: number;
  /** `own` of each member then. */
  own: Map<string, number>;
  /** That of all the members, without what they share counted twice. */
  ownTogether: number;
  /** Their part of the pages of files. */
  shared: number;
}

const idOf = ({ pid, start }: JobProcess) => `${pid}:${start}`;

export class ProportionalMemory {
  /** What the readings of `smaps_rollup` took so far. */
  spentMs = 0;
  private creditMs = AHEAD_MS;
  private creditedAt: number;
  private known = new Map<number, Known>();

  constructor(private readonly sources: MemorySources) {
    this.creditedAt = sources.now();
  }

  jobStarted(): void {
    this.creditMs = AHEAD_MS;
  }

  keepOnly(isThere: (pid: number) => boolean): void {
    for (const pid of this.known.keys()) if (!isThere(pid)) this.known.delete(pid);
  }

  /** The memory of the processes of one job together, in bytes. */
  of(processes: JobProcess[]): number {
    const at = this.sources.now();
    this.creditMs = Math.min(AHEAD_MS, this.creditMs + (at - this.creditedAt) * SHARE);
    this.creditedAt = at;
    const families = this.familiesOf(processes, at);
    const due = families.filter(({ members, known: { read } }) => !read || !isCurrent(members, read) || at - read.at >= FRESH_FOR_MS);
    const lastRead = ({ members, known: { read } }: Family) => (read && isCurrent(members, read) ? read.at : -Infinity);
    const own = ({ members }: Family) => members.reduce((total, member) => total + member.own, 0);
    due.sort((a, b) => (lastRead(a) === lastRead(b) ? own(b) - own(a) : lastRead(a) < lastRead(b) ? -1 : 1));
    for (const family of due) {
      if (this.creditMs <= 0) break;
      family.known.read = this.read(family, at) ?? family.known.read;
    }

    // The part of the files of a family read before another came is too large, as they now share them: it is not added to theirs.
    const lastCame = Math.max(...families.map(({ known }) => known.lastCame));
    let [bytes, sharedBefore, sharedSince] = [0, 0, 0];
    for (const family of families) {
      bytes += ownTogether(family);
      const { read } = family.known;
      if (!read) continue;
      if (read.at < lastCame) sharedBefore += read.shared;
      else sharedSince += read.shared;
    }
    return bytes + Math.max(sharedBefore, sharedSince);
  }

  private familiesOf(processes: JobProcess[], at: number): Family[] {
    const members = new Map(processes.map((process): [number, Member] => [process.pid, { ...process, own: this.ownBytes(process.pid) }]));
    const families = new Map<number, Member[]>();
    for (const member of members.values()) {
      let first = member;
      for (let parent; first.forked && (parent = members.get(first.ppid)) && parent.start <= first.start && parent !== first; ) first = parent;
      families.set(first.pid, [...(families.get(first.pid) ?? []), member]);
    }
    return [...families].map(([pid, family]) => {
      const first = members.get(pid)!;
      return { first, members: family, forked: family.some(({ forked }) => forked), known: this.knownOf(first, family, at) };
    });
  }

  private knownOf(first: Member, family: Member[], at: number): Known {
    const ids = new Set(family.map(idOf));
    let known = this.known.get(first.pid);
    if (known?.start !== first.start) this.known.set(first.pid, (known = { start: first.start, lastCame: at, members: ids }));
    if ([...ids].some((id) => !known.members.has(id))) known.lastCame = at;
    known.members = ids;
    return known;
  }

  private ownBytes(pid: number): number {
    const [, resident, shared] = (this.sources.file(pid, "statm") ?? "").split(" ").map(Number);
    return resident >= shared ? (resident - shared) * this.sources.pageBytes : 0;
  }

  private read({ members, forked }: Family, at: number): Reading | undefined {
    const before = this.sources.threadMs();
    const read = members.flatMap((member) => {
      const memory = this.readOne(member.pid);
      return memory ? [{ member, ...memory }] : [];
    });
    const spent = this.sources.threadMs() - before;
    this.creditMs -= spent;
    this.spentMs += spent;
    if (read.length < members.length) return undefined;
    const reading: Reading = { at, own: new Map(), ownTogether: 0, shared: 0 };
    for (const { member, whole, own, ownPart } of read) {
      reading.own.set(idOf(member), own);
      const parent = read.find((other) => other.member.pid === member.ppid);
      // A process about to replace its program can still run in the memory of its parent itself, then given twice.
      if (member.forked && parent && whole === parent.whole && ownPart === own) continue;
      reading.ownTogether += forked ? ownPart : own;
      reading.shared += Math.max(0, whole - (forked ? ownPart : own));
    }
    return reading;
  }

  /** In bytes: `whole` and `ownPart` are proportional, `own` is not. All are of one moment, as the process may be growing. */
  private readOne(pid: number): { whole: number; own: number; ownPart: number } | undefined {
    const rollup = this.sources.file(pid, "smaps_rollup");
    const text = rollup ?? this.sources.file(pid, "status") ?? "";
    const amount = (name: string) => {
      const kib = new RegExp(`^${name}:\\s*(\\d+) kB$`, "m").exec(text)?.[1];
      return kib === undefined ? undefined : Number(kib) * 1024;
    };
    const [whole, own] = rollup === undefined ? [amount("VmRSS"), amount("RssAnon")] : [amount("Pss"), amount("Anonymous")];
    if (whole === undefined || own === undefined) return undefined;
    return { whole, own, ownPart: amount("Pss_Anon") ?? Math.min(own, whole) };
  }
}

/** Whether the members are those that were read. */
const isCurrent = (members: Member[], { own }: Reading) => members.length === own.size && members.every((member) => own.has(idOf(member)));

function ownTogether({ members, forked, known: { read } }: Family): number {
  if (!forked) return members[0].own;
  if (read && isCurrent(members, read)) return Math.max(0, members.reduce((total, member) => total + member.own - read.own.get(idOf(member))!, read.ownTogether));
  // At least what each has beyond its parent.
  const own = new Map(members.map((member) => [member.pid, member.own]));
  return members.reduce((total, member) => total + (member.forked ? Math.max(0, member.own - (own.get(member.ppid) ?? member.own)) : member.own), 0);
}
