/** Following events across daemon restarts, with and without an epoch in the answers. */
import test from "node:test";
import assert from "node:assert/strict";
import { pullNewEvents } from "../shared/event-cursor.js";
import type { EventsParams, EventsResult, MachineEvent } from "../shared/protocol.js";

/** A daemon with the events 1..latest; without an epoch, it ignores the one it is given. */
function daemon(latest: number, epoch?: number) {
  const events = Array.from({ length: latest }, (_, i) => ({ id: i + 1, ts: 0, type: "queued" }) as MachineEvent);
  return {
    async request(_method: string, params: EventsParams): Promise<any> {
      const restarted = epoch !== undefined && params.epoch !== undefined && params.epoch !== epoch;
      const since = restarted ? 0 : (params.sinceEventId ?? 0);
      return { events: events.filter((e) => e.id > since), latestEventId: latest, epoch } satisfies EventsResult;
    },
  };
}

for (const [name, cursor, latest, epoch, expected, restarted] of [
  ["same daemon", { id: 5, epoch: 1 }, 7, 1, [6, 7], false],
  ["restart, ids past the cursor", { id: 5, epoch: 1 }, 7, 2, [1, 2, 3, 4, 5, 6, 7], true],
  ["restart, ids below the cursor", { id: 5, epoch: 1 }, 2, 2, [1, 2], true],
  ["daemon updated to one with an epoch", { id: 5 }, 7, 1, [1, 2, 3, 4, 5, 6, 7], true],
  ["daemon replaced by one without an epoch", { id: 5, epoch: 1 }, 7, undefined, [1, 2, 3, 4, 5, 6, 7], true],
  ["same daemon, no epoch", { id: 5 }, 7, undefined, [6, 7], false],
  ["restart, no epoch, ids below the cursor", { id: 5 }, 2, undefined, [1, 2], true],
  ["first pull", { id: 0 }, 2, 1, [1, 2], false],
] as const) {
  test(`pullNewEvents: ${name}`, async () => {
    const r = await pullNewEvents(daemon(latest, epoch), cursor);
    assert.deepEqual(r.events.map((e) => e.id), expected);
    assert.equal(r.restarted, restarted);
    assert.deepEqual(r.cursor, { id: latest, epoch });
  });
}
