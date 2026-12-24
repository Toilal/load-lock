/** Free text of requests (#12): bounded and cleaned when stored, and harmless to a terminal. */
import { onCleanup, runCli, startDaemon } from "./testutil.js";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { Machine } from "../core/state.js";
import { eventText } from "../dashboard/view.js";
import { boundedOpKey, boundedText, MAX_CWD, MAX_LABEL, MAX_OP_KEY, MAX_PREFIXED_LABEL, MAX_REASON } from "../shared/text.js";

const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
/** Every C0 and C1 control character, and DEL. */
const CONTROLS = Array.from({ length: 0xa0 }, (_, i) => String.fromCharCode(i)).filter((c) => CONTROL.test(c)).join("");
const COLOR = "\x1b[31mred\x9b0m";

const fields = ({ opKey, reason, agentLabel, cwd }: Record<string, any>) => ({ opKey, reason, agentLabel, cwd });
const all = (text: string) => ({ opKey: text, reason: text, agentLabel: text, cwd: text });

test("a request stores its free text without control characters", () => {
  const { opKey, ...stored } = fields(new Machine().acquire({ agentId: "a", ...all(`x${CONTROLS}y`) }).entry!);
  const clean = `x${" ".repeat(CONTROLS.length)}y`;
  assert.deepEqual(stored, { reason: clean, agentLabel: clean, cwd: clean });
  assert.ok(opKey.startsWith(`${clean}#`), opKey);
});

test("a request stores its free text within the bounds, granted or queued", () => {
  const m = new Machine();
  const long = "é".repeat(5_000);
  for (const agentId of ["granted", "queued"]) {
    const { opKey, reason, agentLabel, cwd } = m.acquire({ agentId, ...all(long) }).entry!;
    assert.deepEqual([opKey, reason, agentLabel, cwd].map((s) => s!.length), [MAX_OP_KEY, MAX_REASON, MAX_LABEL, MAX_CWD]);
  }
  const exact = { opKey: "k".repeat(MAX_OP_KEY), reason: "r".repeat(MAX_REASON), agentLabel: "l".repeat(MAX_LABEL), cwd: "c".repeat(MAX_CWD) };
  assert.deepEqual(fields(m.acquire({ agentId: "exact", ...exact }).entry!), exact, "a text at its bound is kept whole");
});

test("a label prefix is bounded and cleaned as the label, and the agent id that stands for it", () => {
  const m = new Machine();
  const labelOf = (agentId: string, given: object) => m.acquire({ agentId, opKey: "k", reason: "r", ...given }).entry!.agentLabel;
  const [p, l] = ["p".repeat(MAX_LABEL), "l".repeat(MAX_LABEL)];
  assert.equal(labelOf("a", { labelPrefix: `${p}more`, agentLabel: `${l}more` }), `${p}:${l}`);
  assert.equal(labelOf("b\x1b", { labelPrefix: "om\x9bac\n" }), "om ac:b ");
  assert.equal(labelOf("c", { labelPrefix: "\x1b", agentLabel: "l" }), "l", "nothing is left of the prefix");
});

test("op keys that differ only after the bound are distinct requests, each found again", () => {
  const m = new Machine();
  const long = "k".repeat(MAX_OP_KEY);
  const acquire = (opKey: string) => m.acquire({ agentId: "a", opKey, reason: "r" }).entry!;
  const [one, two] = [acquire(`${long}1`), acquire(`${long}2`)];
  assert.notEqual(one.requestId, two.requestId);
  assert.notEqual(one.opKey, two.opKey);
  assert.ok(one.opKey.startsWith("k".repeat(MAX_OP_KEY - 17)) && one.opKey.length === MAX_OP_KEY, one.opKey);
  for (const [opKey, { requestId }] of [[`${long}1`, one], [one.opKey, one], [`${long}2`, two]] as const) {
    assert.equal(acquire(opKey).requestId, requestId);
  }
});

test("op keys that differ only by a control character are distinct requests, each found again", () => {
  const m = new Machine();
  const keys = ["a b", "a\tb", "a\nb"];
  const ids = keys.map((opKey) => m.acquire({ agentId: "a", opKey, reason: "r" }).entry!.requestId);
  assert.equal(new Set(ids).size, keys.length);
  assert.deepEqual(keys.map((opKey) => m.acquire({ agentId: "a", opKey, reason: "r" }).entry!.requestId), ids);
});

test("a cut never leaves half a character", () => {
  assert.equal(boundedText("ab😀", 3), "ab");
  assert.doesNotThrow(() => encodeURIComponent(boundedOpKey("😀".repeat(MAX_OP_KEY))));
});

test("journal entries of an earlier version are cleaned as they are restored", () => {
  const m = new Machine();
  const key = "k".repeat(300);
  const stored = { pool: "heavy", weight: 1, claimedAt: Date.now(), ...all(`${COLOR}${key}`), cwd: `/w${COLOR}` };
  m.restore(
    [
      { ...stored, requestId: "held", agentId: "h", permitToken: "prm_1", phase: "running_untracked" },
      { ...stored, requestId: "queued", agentId: "q", state: "queued" },
    ],
    () => null,
  );
  for (const [requestId, agentId] of [["held", "h"], ["queued", "q"]]) {
    const { opKey, reason, agentLabel, cwd } = fields(m.entryById(requestId));
    for (const text of [opKey, reason, agentLabel, cwd]) assert.doesNotMatch(text, CONTROL);
    assert.deepEqual([opKey.length, reason.length, agentLabel.length], [MAX_OP_KEY, 300 + 11, MAX_PREFIXED_LABEL]);
    assert.equal(m.acquire({ agentId, opKey: `${COLOR}${key}`, reason: "r" }).entry!.requestId, requestId, "its key still finds it");
  }
});

test("a restart keeps the text of a request as stored", () => {
  const m = new Machine();
  const long = "x".repeat(5_000);
  const { entry } = m.acquire({ agentId: "a", ...all(long), labelPrefix: long });
  const restarted = new Machine();
  restarted.restore(m.journalEntries(), () => null);
  assert.deepEqual(fields(restarted.entryById(entry!.requestId)), fields(entry!));
});

test("offers_for_cwd finds a request by the cwd given to acquire", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const cwd = `/work\n${"d".repeat(MAX_CWD)}`;
  const held = await c.request("acquire", { agentId: "a", opKey: "h", reason: "r" });
  const { entry } = await c.request("acquire", { agentId: "b", opKey: "w", reason: "r", cwd });
  await c.request("release", { permitToken: held.entry.permitToken });
  assert.deepEqual((await c.request("offers_for_cwd", { cwd })).offers.map((o: any) => o.requestId), [entry.requestId]);
});

test("run gives back its request when its command is longer than an op key", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.request("acquire", { agentId: "a", opKey: "h", reason: "r" });
  const { code, stderr } = await runCli(d, ["run", "--wait-ms", "0", "--", "true", "x".repeat(MAX_OP_KEY)]);
  assert.equal(code, 68, stderr);
  assert.deepEqual((await c.request("status", {})).pools[0].queue, []);
});

test("run keeps the digest of a long command in its reason", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const { code } = await runCli(d, ["run", "--", "true", "x".repeat(5_000)]);
  assert.equal(code, 0);
  const { events } = await c.request("events", {});
  const { reason } = events.find((e: any) => e.type === "granted").entry;
  assert.match(reason, /^true x+… \(sha256 [0-9a-f]{12}\)$/);
  assert.equal(reason.length, MAX_REASON);
});

test("run sends its op key as given: a daemon of an earlier version matches it so", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  let sent = "";
  const proxy = createServer((from) => {
    const to = connect(d.sock);
    to.pipe(from);
    from.on("data", (data) => {
      sent += data;
      to.write(data);
    });
    from.on("close", () => to.destroy());
    for (const s of [from, to]) s.on("error", () => {});
  });
  onCleanup(t, () => proxy.close());
  const sock = join(d.dir, "proxy.sock");
  await once(proxy.listen(sock), "listening");
  await c.request("acquire", { agentId: "a", opKey: "h", reason: "r" });
  const opKey = "k".repeat(MAX_OP_KEY + 1);
  const { code, stderr } = await runCli({ env: { ...d.env, LOAD_LOCK_SOCKET: sock } }, ["run", "--op-key", opKey, "--wait-ms", "0", "--", "true"]);
  assert.equal(code, 68, stderr);
  assert.ok(sent.includes(`"opKey":"${opKey}"`));
});

test("no control character of a request reaches the terminal", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const acquire = (agentId: string, extra = {}) => c.request("acquire", { agentId, opKey: COLOR, reason: `${COLOR}\nr`, cwd: COLOR, ...extra });
  const held = await acquire("held", { agentLabel: COLOR });
  await acquire(`unlabelled${COLOR}`);
  await acquire(`offered${COLOR}\nx`);
  await acquire("queued", { agentLabel: COLOR });
  const show = async () => {
    for (const args of [["status"], ["status", "--json"], ["top", "--once"], ["recover", "list"], ["events"], ["pending", "--agent", "queued"]]) {
      const { code, stdout } = await runCli(d, args);
      assert.equal(code, 0, args.join(" "));
      assert.doesNotMatch(stdout.replaceAll("\n", ""), CONTROL, args.join(" "));
      if (args[1] === "--json") assert.equal(JSON.parse(stdout).pools[0].queue.at(-1).reason, " [31mred 0m r");
    }
  };
  await show();
  const lines = (await runCli(d, ["status"])).stdout.trimEnd().split("\n");
  assert.equal(lines.length, 1 + 4, "one line for the pool and for each request");
  await c.request("release", { permitToken: held.entry.permitToken });
  const { stdout } = await runCli(d, ["status"]);
  assert.match(stdout, /offer: unlabelled \[31mred 0m — /);
  await show();
});

test("the dashboard cleans what a daemon of an earlier version sends", () => {
  const entry = { requestId: "r", pool: "heavy", agentId: COLOR, opKey: "k", reason: COLOR, weight: 1, state: "queued", since: 0 } as const;
  assert.doesNotMatch(eventText({ id: 1, ts: 0, type: "queued", targetAgent: "a", entry }), CONTROL);
  assert.doesNotMatch(eventText({ id: 1, ts: 0, type: "config_changed", targetAgent: "*", detail: COLOR }), CONTROL);
});
