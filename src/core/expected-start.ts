/**
 * When the requests of a queue should start: the queue played forward by its own rule, a strict FIFO where the
 * first one waits until it fits beside what runs.
 */
import { isDeepStrictEqual } from "node:util";
import type { ExpectedStart, Forecast } from "../shared/protocol.js";

type Confidence = Forecast["confidence"];

/** How long a permit is usually held. */
export interface UsualHold {
  ms: number;
  confidence: Confidence;
}

/** A permit that is held, or will be. `cost` is what the rule of its pool looks at. */
export interface Work<Cost = number> {
  cost: Cost;
  /** How long it still needs, or will; undefined when it is not known. */
  leftMs?: number;
  confidence?: Confidence;
  /** It is past its usual duration: it may end now, or never. */
  overdue?: true;
}

export interface Start {
  inMs: number;
  known: Omit<ExpectedStart, "at">;
}

/**
 * What a pool grants. Whatever fits beside some work fits beside less of it: the starts rest on that.
 */
export interface Rule<Cost> {
  /** False for what does not even start alone. */
  ever: (next: Cost) => boolean;
  fits: (running: Cost[], next: Cost) => boolean;
}

/** The rule of a fixed capacity, where a cost is a weight. */
export const withinCapacity = (capacity: number): Rule<number> => ({
  ever: (weight) => weight <= capacity,
  fits: (running, weight) => running.reduce((sum, each) => sum + each, weight) <= capacity,
});

interface Played {
  inMs: number;
  /** What ended before it could start. */
  after: Work<unknown>[];
}

const HIGHEST_FIRST: Confidence[] = ["good", "low", "guess"];

/**
 * For each request of `queue`, undefined when nothing useful is known. The confidence is the highest one whose
 * durations are enough to give the same start, those below it taken as unknown.
 */
export function expectedStarts<Cost>(rule: Rule<Cost>, ahead: Work<Cost>[], queue: Work<Cost>[]): (Start | undefined)[] {
  const byTrust = HIGHEST_FIRST.map((_, lowest) => {
    const trusted = HIGHEST_FIRST.slice(0, lowest + 1);
    const known = (work: Work<Cost>): Work<Cost> => (work.confidence && trusted.includes(work.confidence) ? work : { cost: work.cost });
    return boundedStarts(rule, ahead.map(known), queue.map(known));
  });
  return byTrust.at(-1)!.map((start, i) => {
    if (!start) return undefined;
    const enough = byTrust.findIndex((starts) => isDeepStrictEqual(starts[i], start));
    const { inMs, ...bound } = start;
    return { inMs, known: { confidence: HIGHEST_FIRST[enough], ...bound } };
  });
}

type BoundedStart = { inMs: number } & Pick<ExpectedStart, "atLeast" | "overdue">;

/**
 * In a strict FIFO, work that ends sooner never delays another: taking the unknown durations as zero gives the
 * earliest start, which is the expected one when taking them as endless gives the same.
 */
function boundedStarts<Cost>(rule: Rule<Cost>, ahead: Work<Cost>[], queue: Work<Cost>[]): (BoundedStart | undefined)[] {
  const earliest = play(rule, ahead, queue, 0);
  const latest = play(rule, ahead, queue, Infinity);
  return queue.map((_, i) => {
    if (!earliest[i]) return undefined;
    const { inMs, after } = earliest[i];
    if (inMs > 0) return inMs === latest[i].inMs ? { inMs } : { inMs, atLeast: true };
    const anyMoment = after.length > 0 && after.every((work) => work.overdue || work.leftMs !== undefined);
    return anyMoment ? { inMs, atLeast: true, overdue: true } : undefined;
  });
}

/** The starts, in the order of the queue, up to the first request that never starts: nothing passes it. */
function play<Cost>(rule: Rule<Cost>, ahead: Work<Cost>[], queue: Work<Cost>[], unknownMs: number): Played[] {
  const running = ahead.map((work) => ({ work, endsMs: work.leftMs ?? unknownMs }));
  let inMs = 0;
  const after: Work<Cost>[] = [];
  const starts: Played[] = [];
  for (const work of queue) {
    if (!rule.ever(work.cost)) break;
    while (!rule.fits(running.map((each) => each.work.cost), work.cost)) {
      running.sort((a, b) => (a.endsMs === b.endsMs ? Number(b.work.overdue ?? false) - Number(a.work.overdue ?? false) : a.endsMs - b.endsMs));
      const ended = running.shift()!;
      inMs = Math.max(inMs, ended.endsMs);
      after.push(ended.work);
    }
    starts.push({ inMs, after: [...after] });
    running.push({ work, endsMs: inMs + (work.leftMs ?? unknownMs) });
  }
  return starts;
}
