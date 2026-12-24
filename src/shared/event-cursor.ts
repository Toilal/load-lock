/** Following the daemon's events with a cursor, across its restarts. */
import type { EventsParams, EventsResult, MachineEvent } from "./protocol.js";

/** The last event seen, and the epoch of the daemon that numbered it. `id` 0: none yet. */
export interface EventCursor {
  id: number;
  /** Absent when that daemon gives none. */
  epoch?: number;
}

export interface NewEvents {
  events: MachineEvent[];
  /** Where to resume from. */
  cursor: EventCursor;
  /** The cursor came from another daemon: `events` starts at the first one of this daemon. */
  restarted: boolean;
}

interface EventSource {
  request(method: string, params: Record<string, unknown>): Promise<any>;
}

export function cursorAt(answer: Pick<EventsResult, "latestEventId" | "epoch">): EventCursor {
  return { id: answer.latestEventId, epoch: answer.epoch };
}

/** Whether `answer` comes from another daemon than the one `cursor` was read from. */
export function daemonRestarted(cursor: EventCursor, answer: Pick<EventsResult, "latestEventId" | "epoch">): boolean {
  if (cursor.id === 0) return false;
  if (cursor.epoch === undefined && answer.epoch === undefined) return answer.latestEventId < cursor.id;
  return cursor.epoch !== answer.epoch;
}

/** The events after `cursor`, or all of the daemon's when it is not the one the cursor was read from. */
export async function pullNewEvents(
  client: EventSource,
  cursor: EventCursor,
  filter: Pick<EventsParams, "agentId"> = {},
): Promise<NewEvents> {
  const pull = (from: EventCursor): Promise<EventsResult> =>
    client.request("events", { ...filter, sinceEventId: from.id, epoch: from.epoch });
  let answer = await pull(cursor);
  const restarted = daemonRestarted(cursor, answer);
  const startsOver = cursor.epoch !== undefined && answer.epoch !== undefined;
  if (restarted && !startsOver) answer = await pull({ id: 0 });
  return { events: answer.events, cursor: cursorAt(answer), restarted };
}
