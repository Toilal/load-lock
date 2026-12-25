import "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { requestPermit } from "../shared/weight.js";

/** A daemon of capacity 1 that notes the methods it is asked for. */
function daemon(epoch?: number, live: string[] = []) {
  const asked: string[] = [];
  const answers: Record<string, unknown> = { hello: { epoch }, status: { pools: [{ pool: "heavy", capacity: 1 }] }, acquire: { state: "queued" }, pending: { offers: [], queue: live.map((opKey) => ({ opKey })), paused: [], held: [] } };
  return { asked, request: async (method: string) => (asked.push(method), answers[method] as any) };
}

test("a daemon that would queue a weight above the capacity for ever is not asked for it (#40)", async () => {
  const old = daemon();
  await assert.rejects(requestPermit(old, { agentId: "a", opKey: "k", weight: 2 }), { code: "invalid", message: /"heavy" has a capacity of 1/ });
  assert.deepEqual(old.asked, ["hello", "status", "pending"]);
  await requestPermit(old, { agentId: "a", opKey: "k", pool: "missing", weight: 2 });
  assert.equal(old.asked.at(-1), "acquire", "an unknown pool is for the daemon to refuse");
});

test("a daemon that refuses such a weight itself decides, and an ordinary request costs one call (#40)", async () => {
  const recent = daemon(1);
  await requestPermit(recent, { agentId: "a", opKey: "k", weight: 2 });
  assert.deepEqual(recent.asked, ["hello", "acquire"]);
  for (const weight of [undefined, 1]) {
    const old = daemon();
    await requestPermit(old, { agentId: "a", opKey: "k", weight });
    assert.deepEqual(old.asked, ["acquire"]);
  }
});

test("a live request of an older daemon is found again, whatever the capacity has become (#40)", async () => {
  const old = daemon(undefined, ["k"]);
  assert.deepEqual(await requestPermit(old, { agentId: "a", opKey: "k", weight: 2 }), { state: "queued" });
  await assert.rejects(requestPermit(old, { agentId: "a", opKey: "other", weight: 2 }), { code: "invalid" });
});
