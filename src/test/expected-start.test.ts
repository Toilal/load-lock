/** When a queued request should start (#206): the queue played forward, its texts, and what each surface shows. */
import { type CleanupScope, cliMainPath, daemonEnv, onCleanup, runCli, runNode, startDaemon, tempDir } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { expectedStarts, withinCapacity, type Work } from "../core/expected-start.js";
import { defaultConfig, Machine } from "../core/state.js";
import { lineText, renderFrame } from "../dashboard/frame.js";
import { buildDashboardView } from "../dashboard/view.js";
import { startText, waitEstimate } from "../shared/next-action.js";
import type { EntrySnapshot, ExpectedStart, StatusResult } from "../shared/protocol.js";
import { roughDuration } from "../shared/text.js";
import { hermesTools, noPython } from "./hermes-tools.js";
import { connectMcp, openCodeTools } from "./surfaces.js";

const MIN = 60_000;
const known = (minutes: number, weight = 1, confidence: Work["confidence"] = "good"): Work => ({ cost: weight, leftMs: minutes * MIN, confidence });
const unknown = (weight = 1): Work => ({ cost: weight });
const overdue = (weight = 1): Work => ({ cost: weight, confidence: "good", overdue: true });

/** `5` in 5 minutes, `">5"` not before, "now" any moment, undefined when nothing is known. */
const starts = (capacity: number, ahead: Work[], queue: Work[]) =>
  expectedStarts(withinCapacity(capacity), ahead, queue).map((start) => start && (start.known.overdue ? "now" : start.known.atLeast ? `>${start.inMs / MIN}` : start.inMs / MIN));

test("AC-9: the queue is played in its strict order, with the weights and the durations of all those before", () => {
  assert.deepEqual(starts(1, [known(5)], [known(3), known(2), known(1)]), [5, 8, 10]);
  assert.deepEqual(starts(2, [known(5), known(9)], [known(3), known(2)]), [5, 8]);
  assert.deepEqual(starts(2, [known(5), known(9)], [known(3, 2), known(2)]), [9, 12], "a lighter request does not pass a heavier one");
  assert.deepEqual(starts(3, [known(4, 2), known(6)], [known(1), known(1), known(5, 3)]), [4, 4, 6]);
});

test("AC-10: an unknown duration gives a lower bound where it changes the start, and only there", () => {
  assert.deepEqual(starts(1, [known(5)], [unknown(), known(1)]), [5, ">5"]);
  assert.deepEqual(starts(2, [known(5), unknown()], [known(1, 2)]), [">5"]);
  assert.deepEqual(starts(2, [known(5), known(6)], [unknown(), known(1), known(1)]), [5, ">5", ">6"]);
  assert.deepEqual(starts(3, [known(5, 2), unknown()], [known(1, 2)]), [5], "it fits beside the unknown one");
});

test("AC-11: nothing is said when nothing is known of the work ahead", () => {
  assert.deepEqual(starts(1, [unknown()], [known(1), unknown()]), [undefined, ">1"]);
  assert.deepEqual(starts(1, [unknown()], [unknown(), known(1)]), [undefined, undefined]);
  assert.deepEqual(starts(2, [known(5), unknown()], [known(1)]), [undefined], "either may end first");
});

test("AC-12: behind work past its usual duration, the turn may come any moment, and those after have a lower bound", () => {
  assert.deepEqual(starts(1, [overdue()], [known(3), known(1)]), ["now", ">3"]);
  assert.deepEqual(starts(2, [overdue(), unknown()], [known(1)]), ["now"]);
  assert.deepEqual(starts(1, [overdue()], [unknown(), known(1)]), ["now", undefined]);
});

test("AC-13: a request heavier than the capacity has no start, nor those behind it", () => {
  assert.deepEqual(starts(1, [known(5)], [known(1), known(1, 2), known(1)]), [5, undefined, undefined]);
  assert.deepEqual(starts(0, [known(5)], [known(1)]), [undefined]);
});

test("AC-14: the confidence is the lowest of the durations the start rests on", () => {
  const of = (ahead: Work[], queue: Work[]) => expectedStarts(withinCapacity(1), ahead, queue).map((start) => start?.known.confidence);
  assert.deepEqual(of([known(5)], [known(1, 1, "low"), known(1, 1, "guess"), known(1)]), ["good", "low", "guess"]);

  const beside = (capacity: number, ahead: Work[], queue: Work[]) => expectedStarts(withinCapacity(capacity), ahead, queue).at(-1)?.known.confidence;
  assert.equal(beside(2, [known(5), known(6, 1, "guess")], [known(1)]), "guess", "the one still running might have ended first");
  assert.equal(beside(3, [known(5, 2), known(6, 1, "guess")], [known(1, 2)]), "good", "whatever the other lasts");
  assert.equal(beside(2, [known(5), known(3, 1, "low")], [known(1, 2)]), "low");
  assert.equal(beside(1, [{ cost: 1, confidence: "low", overdue: true }], [known(1)]), "low");
  assert.equal(beside(1, [known(5), unknown()], [known(1)]), "good", "a lower bound");
});

const T = 1_000_000_000;
const start = (minutes: number, more: Partial<ExpectedStart> = {}): ExpectedStart => ({ at: T + minutes * MIN, confidence: "good", ...more });

test("the texts of a start: rounded, marked when little is known, and never a countdown below zero", () => {
  assert.equal(startText(start(6.2), T), "starts in ~6m");
  assert.equal(startText(start(6.2, { confidence: "low" }), T), "starts in ~6m?");
  assert.equal(startText(start(4, { confidence: "guess", atLeast: true }), T), "not before ~4m");
  for (const gone of [start(0), start(-3), start(-3, { confidence: "low", atLeast: true }), start(0, { atLeast: true, overdue: true })]) {
    assert.equal(startText(gone, T), "may start any moment");
  }
  assert.deepEqual([1, 24_000, 57_000, 90_000, 3_599_000, 7_400_000].map(roughDuration), ["10s", "20s", "1m", "2m", "1h 00m", "2h 05m"]);
});

test("AC-17: without an expected start, the estimate is that of one holder, or nothing", () => {
  const ahead = { usualHoldMs: 60_000, heldForMs: 1_000 };
  assert.match(waitEstimate({ entry: {}, ahead }, T)!, /^Estimate for one holder, not for your whole wait/);
  assert.equal(waitEstimate({ entry: {} }, T), undefined);
  assert.match(waitEstimate({ entry: { expectedStart: start(6) }, ahead }, T)!, /^This request: starts in ~6m\. It is an estimate: /);
  assert.match(waitEstimate({ entry: { expectedStart: start(6, { confidence: "low" }) } }, T)!, /little that is known/);
});

test("AC-8: the start is the end of the usual duration of the holder, whatever time it is asked at", () => {
  let now = T;
  const m = new Machine(() => now, defaultConfig());
  const ask = (agentId: string, opKey = "op") => m.acquire({ agentId, opKey, reason: "r" }).entry!;
  const first = ask("a");
  now += 5 * MIN;
  m.release(first.permitToken!);
  const heldAt = now;
  const holder = ask("a");
  now += 2 * MIN;
  const expected = { at: heldAt + 5 * MIN, confidence: "low" };
  assert.deepEqual(ask("b", "other").expectedStart, expected);
  now += MIN;
  assert.deepEqual(m.pending("b").queue[0].expectedStart, expected);
  const [queued] = m.status().pools[0].queue;
  assert.deepEqual(queued.expectedStart, expected);
  now += 3 * MIN;
  assert.deepEqual(m.pending("b").queue[0].expectedStart, { at: now, confidence: "low", atLeast: true, overdue: true });
  now = heldAt - 60 * MIN;
  assert.equal(m.pending("b").queue[0].expectedStart!.at, now + 5 * MIN, "the clock went back");
  m.release(holder.permitToken!);
  assert.equal(m.pending("b").offers[0].expectedStart, undefined);
  assert.equal(ask("c").expectedStart, undefined, "the one ahead was never seen");
});

test("AC-16, AC-17: the dashboards show the start on the line of the queue, and the line as before without one", () => {
  const entry = (requestId: string, expectedStart?: ExpectedStart) =>
    ({ requestId, pool: "heavy", agentId: requestId, opKey: "k", reason: "why", weight: 1, state: "queued", since: T - 3 * MIN, expectedStart }) as EntrySnapshot;
  const status = {
    daemon: { pid: 1, startedAt: T, protocolVersion: 1 },
    config: { version: 1 },
    pools: [{ pool: "heavy", capacity: 1, used: 1, holders: [], offers: [], queue: [entry("q1", start(6)), entry("q2")], paused: [] }],
  } as unknown as StatusResult;
  const inputs = { status, inspect: null, events: [], state: "live", lastSyncAt: T, now: T } as unknown as Parameters<typeof buildDashboardView>[0];
  const view = buildDashboardView(inputs);
  const lines = renderFrame(view, 200).map(lineText);
  assert.ok(lines.includes("  QUEUE  #1  starts in ~6m · q1 — why (waiting 3m 00s)"), lines.join("\n"));
  assert.ok(lines.includes("  QUEUE  #2  q2 — why (waiting 3m 00s)"), lines.join("\n"));

  const long = { agentLabel: "a label of some length ".repeat(5), reason: "a reason of some length ".repeat(20), weight: 2, position: 12 };
  for (const [expected, text] of [[start(6), "starts in ~6m"], [start(65, { confidence: "low" }), "starts in ~1h 05m?"], [start(0, { atLeast: true, overdue: true }), "may start any moment"]] as const) {
    status.pools[0].queue = [{ ...entry("q1", expected), ...long }];
    for (const width of [40, 100]) assert.ok(renderFrame(buildDashboardView(inputs), width).map(lineText).some((l) => l.startsWith(`  QUEUE  #12  ${text}`)), `${text}, ${width} columns`);
  }
});

const TOLD = /^This request: (may start any moment|not before ~10s)\. It is an estimate, from little that is known of the work ahead: /;

/** One permit, held; every operation named here has ended once before, at once. */
async function startWithKnownWork(t: CleanupScope) {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const acquire = (opKey: string) => c.request("acquire", { agentId: "holder", opKey, reason: "secret words" });
  for (const opKey of ["secret words", "k1", "k2", "k3", "k4"]) await c.request("release", { permitToken: (await acquire(opKey)).entry.permitToken });
  await acquire("secret words");
  return d;
}

test("AC-15, AC-16, AC-18: a queued agent is told when it should start, and so is its user", async (t) => {
  const d = await startWithKnownWork(t);
  const cli = await runCli(d, ["acquire", "--op-key", "k1", "--reason", "r", "--agent", "cli"]);
  const mcpAnswer = (await (await connectMcp(t, d)).callTool({ name: "acquire", arguments: { reason: "private words", op_key: "k2" } })) as { content: { text: string }[] };
  const opencode = await (await openCodeTools(t, d))("acquire", { reason: "r", op_key: "k3" });
  for (const answer of [JSON.parse(cli.stdout), JSON.parse(mcpAnswer.content[0].text), opencode]) {
    assert.equal(answer.state, "queued");
    assert.match(answer.estimate, TOLD);
    assert.doesNotMatch(JSON.stringify(answer), /secret words/);
  }
  assert.match((await runCli(d, ["status"])).stdout, /\n {2}queued #1: .*\(may start any moment\)/);

  const hook = async (tool_response: unknown) => runNode([cliMainPath, "hook", "claude-code", "tell-queued"], { env: d.env, input: JSON.stringify({ session_id: "s", tool_response }) });
  const { text } = mcpAnswer.content[0];
  const answers = await Promise.all([text, mcpAnswer.content, mcpAnswer].map(hook));
  for (const r of answers) {
    assert.equal(r.code, 0);
    assert.match(JSON.parse(r.stdout).systemMessage, /^load-lock: queued #2, may start any moment$/);
  }
});

test("AC-15: a queued Hermes agent is told when it should start", { skip: noPython }, async (t) => {
  const d = await startWithKnownWork(t);
  const r = await hermesTools(d, t)("h_acquire", { agent_id: "me", op_key: "k4", reason: "r" });
  assert.equal(r.state, "queued");
  assert.match(r.estimate, TOLD);
});

test("AC-18: the message of the hook, and none when nothing is queued or the answer cannot be read", async (t) => {
  const dir = tempDir("ll-told-", t);
  const say = async (tool_response: unknown) => {
    const r = await runNode([cliMainPath, "hook", "claude-code", "tell-queued"], { env: daemonEnv(dir), input: JSON.stringify({ tool_response }) });
    assert.deepEqual([r.code, r.stderr], [0, ""]);
    return r.stdout && JSON.parse(r.stdout).systemMessage;
  };
  const queued = (more: object) => JSON.stringify({ state: "queued", reason: "free text", ...more });
  const at = Date.now() + 6 * MIN;
  const cases: [unknown, string][] = [
    [queued({ queue_position: 2, entry: { expectedStart: { at, confidence: "good" } } }), "load-lock: queued #2, starts in ~6m"],
    [queued({ queue_position: 2, entry: {} }), "load-lock: queued #2"],
    [queued({ queue_position: "free text", entry: { expectedStart: { at: "free text" } } }), "load-lock: queued"],
    [JSON.stringify({ state: "granted" }), ""],
    ["Error: no daemon", ""],
    [[{ type: "text" }, null], ""],
    [null, ""],
    [undefined, ""],
  ];
  assert.deepEqual(await Promise.all(cases.map(([response]) => say(response))), cases.map(([, message]) => message));
});
