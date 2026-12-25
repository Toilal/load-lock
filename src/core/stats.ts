/**
 * Waits and hold durations of the permits that ended since the daemon started,
 * by operation and by agent. Bounded, in memory only.
 */
import { type DurationStats, type PermitStats, RUN_LABEL, type StatsResult } from "../shared/protocol.js";

export const PERMITS_KEPT = 100;
export const OPERATIONS_KEPT = 200;

export interface EndedPermit {
  operation: string;
  agentId: string;
  agentLabel?: string;
  /** From the request to its grant; unknown for a permit restored from the journal of an older daemon. */
  waitMs?: number;
  /** From the grant to the end. */
  heldMs: number;
  /** Taken back rather than ended by its owner or its job. */
  reclaimed: boolean;
}

export class EndedPermits {
  /** The last permits of each operation, oldest first; the operation that ended last comes last. */
  private byOperation = new Map<string, { permit: EndedPermit; order: number }[]>();
  private ended = 0;

  add(permit: EndedPermit): void {
    const { operation } = permit;
    const kept = this.byOperation.get(operation) ?? [];
    kept.push({ permit, order: this.ended++ });
    if (kept.length > PERMITS_KEPT) kept.shift();
    this.byOperation.delete(operation);
    this.byOperation.set(operation, kept);
    if (this.byOperation.size > OPERATIONS_KEPT) this.byOperation.delete(this.byOperation.keys().next().value!);
  }

  /** The median hold of the operation, reclaimed permits left out; undefined when none has ended. */
  usualHoldMs(operation: string): number | undefined {
    const permits = (this.byOperation.get(operation) ?? []).map(({ permit }) => permit);
    return durations(permits.filter((p) => !p.reclaimed).map((p) => p.heldMs))?.medianMs;
  }

  report(): Pick<StatsResult, "operations" | "agents" | "kept"> {
    const operations = [...this.byOperation].reverse();
    const byAgent = new Map<string, EndedPermit[]>();
    const latestFirst = operations.flatMap(([, kept]) => kept).sort((a, b) => b.order - a.order);
    for (const { permit } of latestFirst) {
      const permits = byAgent.get(permit.agentId);
      if (permits) permits.push(permit);
      else byAgent.set(permit.agentId, [permit]);
    }
    return {
      operations: operations.map(([operation, kept]) => ({ operation, ...summary(kept.map(({ permit }) => permit)) })),
      agents: [...byAgent].map(([agentId, permits]) => ({ agentId, agentLabel: labelOf(permits), ...summary(permits) })),
      kept: { permitsPerOperation: PERMITS_KEPT, operations: OPERATIONS_KEPT },
    };
  }
}

/** The latest label that names the agent. */
const labelOf = (permits: EndedPermit[]) => (permits.find((p) => p.agentLabel !== undefined && p.agentLabel !== RUN_LABEL) ?? permits[0]).agentLabel;

function summary(permits: EndedPermit[]): { completed: PermitStats; reclaimed: PermitStats } {
  return {
    completed: permitStats(permits.filter((p) => !p.reclaimed)),
    reclaimed: permitStats(permits.filter((p) => p.reclaimed)),
  };
}

function permitStats(permits: EndedPermit[]): PermitStats {
  return {
    count: permits.length,
    wait: durations(permits.flatMap((p) => p.waitMs ?? [])),
    held: durations(permits.map((p) => p.heldMs)),
  };
}

function durations(values: number[]): DurationStats | undefined {
  if (values.length === 0) return undefined;
  const sorted = values.sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const medianMs = sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
  return { medianMs, longestMs: sorted[sorted.length - 1] };
}
