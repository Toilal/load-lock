/**
 * When the requests of a queue should start: the queue played forward by its own rule, a strict FIFO where the
 * first one waits until its weight fits.
 */
import type { ExpectedStart, Forecast } from "../shared/protocol.js";

type Confidence = Forecast["confidence"];

/** How long a permit is usually held. */
export interface UsualHold {
  ms: number;
  confidence: Confidence;
}

/** A permit that is held, or will be. */
export interface Work {
  weight: number;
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

interface Played {
  inMs: number;
  /** What ended before it could start. */
  after: Work[];
}

const LOWEST_FIRST: Confidence[] = ["guess", "low", "good"];

/**
 * For each request of `queue`, undefined when nothing useful is known. In a strict FIFO, work that ends sooner never
 * delays another: taking the unknown durations as zero gives the earliest start, which is the expected one when
 * taking them as endless gives the same.
 */
export function expectedStarts(capacity: number, ahead: Work[], queue: Work[]): (Start | undefined)[] {
  const earliest = play(capacity, ahead, queue, 0);
  const latest = play(capacity, ahead, queue, Infinity);
  return queue.map((_, i) => {
    if (!earliest[i]) return undefined;
    const { inMs, after } = earliest[i];
    const confidence = LOWEST_FIRST.find((each) => after.some((work) => work.confidence === each));
    if (!confidence) return undefined;
    if (inMs === latest[i].inMs) return { inMs, known: { confidence } };
    if (inMs > 0) return { inMs, known: { confidence, atLeast: true } };
    return after.every((work) => work.overdue || work.leftMs !== undefined) ? { inMs, known: { confidence, atLeast: true, overdue: true } } : undefined;
  });
}

/** The starts, in the order of the queue, up to the first request that is heavier than the capacity: it is never admitted. */
function play(capacity: number, ahead: Work[], queue: Work[], unknownMs: number): Played[] {
  const running = ahead.map((work) => ({ work, endsMs: work.leftMs ?? unknownMs }));
  let used = ahead.reduce((sum, { weight }) => sum + weight, 0);
  let inMs = 0;
  const after: Work[] = [];
  const starts: Played[] = [];
  for (const work of queue) {
    if (work.weight > capacity) break;
    while (used + work.weight > capacity) {
      running.sort((a, b) => (a.endsMs === b.endsMs ? Number(b.work.overdue ?? false) - Number(a.work.overdue ?? false) : a.endsMs - b.endsMs));
      const ended = running.shift()!;
      used -= ended.work.weight;
      inMs = Math.max(inMs, ended.endsMs);
      after.push(ended.work);
    }
    starts.push({ inMs, after: [...after] });
    running.push({ work, endsMs: inMs + (work.leftMs ?? unknownMs) });
    used += work.weight;
  }
  return starts;
}
