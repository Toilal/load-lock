/**
 * The life of the `await-offer` watcher (#10): the hooks of the Claude Code
 * plugin, run on the events that Claude Code fires, against a real daemon.
 */
import { type CleanupScope, cliMainPath, daemonEnv, type DaemonHandle, inOtherHarness, onCleanup, runNode, startDaemon, tempDir, until } from "./testutil.js";
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sessionIdentity } from "../shared/identity.js";

const HOOKS_JSON = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "claude-code", "hooks", "hooks.json");
const AGENT = "claude-code:s1";

const ANNOUNCE = new URL("./announce.js", import.meta.url).href;

/** This process stands for Claude Code: its watchers hold their key under it. */
const noProcess = sessionIdentity({ env: {}, startPid: process.pid, fallback: "none" }).source === "fallback" && "no process to go by";

type Hook = (args: string[]) => string[];
const here: Hook = (args) => args;

/** Every hook run ends within its test. */
const running: Promise<unknown>[] = [];
/** The Stop hooks among them. */
const stopHooks: Promise<unknown>[] = [];
afterEach(() => Promise.allSettled([...running.splice(0), ...stopHooks.splice(0)]));

/** Runs the hooks wired on a Claude Code event, all at once as Claude Code does but for a Stop hook held back by `stopAfter`, by the name of each. */
function fire(d: DaemonHandle, event: string, input: Record<string, unknown> = {}, { ms = 20_000, as = here, env = {} as Record<string, string>, stopAfter = undefined as Promise<unknown> | undefined } = {}) {
  const groups: { hooks: { command: string }[] }[] = JSON.parse(readFileSync(HOOKS_JSON, "utf8")).hooks[event] ?? [];
  const subs = groups.flatMap((g) => g.hooks.map((h) => h.command.split(" ").pop()!));
  const run = (sub: string) =>
    runNode(as([cliMainPath, "hook", "claude-code", sub]), {
      env: { ...d.env, ...env, LOAD_LOCK_AWAIT_MS: String(ms) },
      input: JSON.stringify({ hook_event_name: event, session_id: "s1", ...input }),
    });
  const runs = Object.fromEntries(subs.map((sub) => [sub, sub === "stop" && stopAfter ? stopAfter.then(() => run(sub)) : run(sub)]));
  running.push(...Object.values(runs));
  if ("stop" in runs) stopHooks.push(runs.stop);
  return runs;
}

/** A daemon, and requests of the session queued behind a holder. */
async function sessionOn(t: CleanupScope) {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-await-", t);
  const hookCalls = tempDir("ll-calls-", t);
  const waitCalls = tempDir("ll-calls-", t);
  d.env = { ...d.env, NODE_OPTIONS: `--import=${ANNOUNCE}`, ANNOUNCE_DIR: hookCalls };
  /** Resolves once `count` processes had an answer to each of `calls`. */
  const answered = (dir: string, count: number, calls: string[]) =>
    until(`${calls} answered to ${count}`, () => {
      const files = readdirSync(dir);
      const pids = new Set(files.map((name) => name.split(".")[1]));
      return [...pids].filter((pid) => calls.every((call) => files.includes(`${call}.${pid}`))).length === count;
    }, undefined, 20);
  const c = d.client();
  onCleanup(t, () => c.close());
  return {
    d,
    c,
    /** Queues a request; `offer` frees the permit it waits for. */
    async queue(opKey: string) {
      const holder = await c.request("acquire", { agentId: "holder", opKey, reason: "holding" });
      const { state, entry } = await c.request("acquire", { agentId: AGENT, opKey, reason: "waiting", cwd });
      assert.equal(state, "queued");
      return { requestId: entry.requestId as string, offer: () => c.request("release", { permitToken: holder.entry.permitToken }) };
    },
    offered: async () => (await c.request("pending", { agentId: AGENT })).offers[0],
    /**
     * Resolves once `count` watchers hold their key and have looked for an offer, and the
     * Stop hooks have ended: one still running may tell of the next offer in their place.
     * Asking the daemon for a key would take it from a watcher still starting.
     */
    async watching(count = 1) {
      await Promise.all(stopHooks);
      await answered(hookCalls, count, ["hold", "pending"]);
    },
    /** Resolves once the watcher has looked for an offer since `change`. */
    async lookedAfter(change: () => Promise<unknown>) {
      for (const name of readdirSync(hookCalls)) if (name.startsWith("pending.")) rmSync(join(hookCalls, name));
      await change();
      await this.watching();
    },
    /** How many times the watchers have looked for an offer. */
    looks: () => readdirSync(hookCalls).filter((name) => name.startsWith("pending.")).reduce((sum, name) => sum + statSync(join(hookCalls, name)).size, 0),
    /** What happened to a request. */
    eventsOf: async (requestId: string) =>
      (await c.request("events", { agentId: AGENT })).events.filter((ev: any) => ev.entry?.requestId === requestId).map((ev: any) => ev.type),
    /** Runs `load-lock wait` for a request. */
    wait: (requestId: string) =>
      runNode([cliMainPath, "wait", "--id", requestId, "--agent", AGENT], { env: { ...d.env, ANNOUNCE_DIR: waitCalls } }),
    /** Resolves once that wait has looked at the request. */
    waitBegun: () => answered(waitCalls, 1, ["pending"]),
    async claimAndRelease() {
      const { entry } = await c.request("claim", { offerToken: (await this.offered()).offerToken, agentId: AGENT });
      await c.request("release", { permitToken: entry.permitToken });
    },
  };
}

const silent = (r: { code: number | null; stderr: string }, why?: string) => assert.deepEqual([r.code, r.stderr], [0, ""], why);

/** Which hooks of a Stop event told the session of its offer. */
async function tellers(hooks: ReturnType<typeof fire>): Promise<string[]> {
  const [stop, watcher] = await Promise.all([hooks.stop, hooks["await-offer"]]);
  assert.ok(stop.stdout === "" || JSON.parse(stop.stdout).decision === "block", stop.stdout);
  assert.ok(watcher.code === 0 || watcher.code === 2, `the watcher exits ${watcher.code}: ${watcher.stderr}`);
  return [...(stop.stdout ? ["stop"] : []), ...(watcher.code === 2 ? ["await-offer"] : [])];
}

test("a session is woken again by its second offer, queued long after its start", async (t) => {
  const s = await sessionOn(t);
  silent(await fire(s.d, "SessionStart", { source: "startup" }, { ms: 500 })["await-offer"]);

  for (const [opKey, stop_hook_active] of [["w1", false], ["w2", true]] as const) {
    const { offer, requestId } = await s.queue(opKey);
    const hooks = fire(s.d, "Stop", { stop_hook_active });
    assert.equal((await hooks.stop).stdout, "");
    assert.ok(hooks["await-offer"], "Stop arms a watcher");
    await s.watching();
    await offer();
    const { code, stderr } = await hooks["await-offer"];
    assert.equal(code, 2, opKey);
    assert.ok(stderr.includes(requestId), stderr);
    await s.claimAndRelease();
  }
});

test("an offer made during the turn that queued the request is told then", async (t) => {
  const s = await sessionOn(t);
  const { offer, requestId } = await s.queue("w");
  const watcher = fire(s.d, "PostToolUse", { tool_name: "mcp__load-lock__acquire" })["await-offer"];
  assert.ok(watcher, "the acquire tool arms a watcher");
  await s.watching();
  await offer();
  const { code, stderr } = await watcher;
  assert.equal(code, 2);
  assert.ok(stderr.includes(requestId), stderr);
});

test("a session is woken when capacity frees after it gave up asking again for its queued request (#69)", async (t) => {
  const s = await sessionOn(t);
  const { offer, requestId } = await s.queue("w");
  const watcher = fire(s.d, "Stop")["await-offer"];
  await s.watching();
  const again = s.c.request("acquire", { agentId: AGENT, opKey: "w", reason: "waiting", waitMs: 5_000 }, { signal: AbortSignal.timeout(100) });
  await assert.rejects(again, { name: "TimeoutError" });
  // Its wait has ended in the daemon, which would else claim the offer for it.
  for (let i = 0; i < 2; i++) await s.c.request("hello");
  await offer();
  const { code, stderr } = await watcher;
  assert.equal(code, 2);
  assert.ok(stderr.includes(requestId), stderr);
});

test("a session is woken when capacity frees while the daemon ends a call it gave up for its queued request (#139)", async (t) => {
  const s = await sessionOn(t);
  const { offer, requestId } = await s.queue("w");
  const watcher = fire(s.d, "Stop")["await-offer"];
  await s.watching();
  const again = s.c.request("acquire", { agentId: AGENT, opKey: "w", reason: "waiting", waitMs: 5_000 }, { signal: AbortSignal.timeout(100) });
  s.d.child.kill("SIGSTOP");
  await assert.rejects(again, { name: "TimeoutError" });
  const freed = offer();
  s.d.child.kill("SIGCONT");
  await freed;
  const { code, stderr } = await watcher;
  assert.equal(code, 2);
  assert.ok(stderr.includes(requestId), stderr);
  assert.deepEqual(await s.eventsOf(requestId), ["queued", "offered"], "nothing is claimed for the call given up");
});

test("a session is woken when a permit granted to a call given up just after is offered again (#139)", async (t) => {
  const s = await sessionOn(t);
  const { offer, requestId } = await s.queue("w");
  const watcher = fire(s.d, "Stop")["await-offer"];
  await s.watching();
  const again = s.c.request("acquire", { agentId: AGENT, opKey: "w", reason: "waiting", waitMs: 15_000 });
  await s.lookedAfter(offer);
  const { state, entry } = await again;
  assert.equal(state, "granted");
  await s.c.request("release", { permitToken: entry.permitToken, givenUp: true });
  const { code, stderr } = await watcher;
  assert.equal(code, 2);
  assert.ok(stderr.includes(requestId), stderr);
});

test("a session is woken when a permit is granted to a call whose client is already gone (#169)", async (t) => {
  const s = await sessionOn(t);
  const { offer, requestId } = await s.queue("w");
  const watcher = fire(s.d, "Stop")["await-offer"];
  await s.watching();
  const other = s.d.client();
  const cut = assert.rejects(other.request("acquire", { agentId: AGENT, opKey: "w", reason: "waiting", waitMs: 15_000 }), /connection closed/);
  await other.request("hello");
  s.d.child.kill("SIGSTOP");
  const freed = offer();
  other.close();
  s.d.child.kill("SIGCONT");
  await Promise.all([cut, freed]);
  const { code, stderr } = await watcher;
  assert.equal(code, 2);
  assert.ok(stderr.includes(requestId), stderr);
  assert.deepEqual(await s.eventsOf(requestId), ["queued", "offered", "claimed", "offered"]);
});

test("a watcher ends silently when the session claims its offer, started or not (#139)", async (t) => {
  for (const started of [false, true]) {
    const s = await sessionOn(t);
    const { offer } = await s.queue("w");
    const watcher = fire(s.d, "Stop", {}, { ms: 60_000 })["await-offer"];
    await s.watching();
    await offer();
    const { entry } = await s.c.request("claim", { offerToken: (await s.offered()).offerToken, agentId: AGENT });
    if (started) await s.c.request("mark_started", { permitToken: entry.permitToken });
    const from = Date.now();
    silent(await watcher);
    assert.ok(Date.now() - from < 20_000);
    assert.equal((await s.c.request("permit_info", { permitToken: entry.permitToken })).held, true);
  }
});

test("a watcher looks no more often for the events of others while a claimed permit may be given back (#139)", async (t) => {
  const s = await sessionOn(t);
  const { offer } = await s.queue("w");
  const watcher = fire(s.d, "Stop", {}, { ms: 60_000 })["await-offer"];
  await s.watching();
  await offer();
  await s.lookedAfter(async () => s.c.request("claim", { offerToken: (await s.offered()).offerToken, agentId: AGENT }));
  const from = Date.now();
  const events = 20;
  for (let i = 0; i < events; i++) {
    const { entry } = await s.c.request("acquire", { agentId: "other", opKey: `o${i}`, reason: "waiting" });
    await s.c.request("cancel", { requestId: entry.requestId, agentId: "other" });
  }
  await delay(1_500);
  const looks = s.looks();
  assert.ok(looks > 0 && looks < events * 2, `${looks} looks`);
  silent(await watcher);
  assert.ok(Date.now() - from < 20_000);
});

test("a watcher ends at once, or as soon as, the session has nothing queued or offered", async (t) => {
  const s = await sessionOn(t);
  for (const event of ["SessionStart", "PostToolUse", "Stop"]) {
    const from = Date.now();
    silent(await fire(s.d, event)["await-offer"], event);
    assert.ok(Date.now() - from < 10_000, event);
  }
  const { requestId } = await s.queue("w");
  const waiting = fire(s.d, "Stop")["await-offer"];
  await s.watching();
  await s.c.request("cancel", { requestId, agentId: AGENT });
  silent(await waiting);
});

test("an offer is told once, by the Stop hook or by the watcher", async (t) => {
  const s = await sessionOn(t);
  await (await s.queue("w1")).offer();
  const first = fire(s.d, "Stop", { stop_hook_active: false }, { ms: 3_000 });
  assert.equal((await tellers(first)).length, 1);

  await s.claimAndRelease();
  await (await s.queue("w2")).offer();
  const second = fire(s.d, "Stop", { stop_hook_active: true });
  assert.equal((await second.stop).stdout, "", "silent in a session it already continued");
  assert.equal((await second["await-offer"]).code, 2);
  const third = fire(s.d, "Stop", { stop_hook_active: false }, { ms: 3_000 });
  assert.equal((await third.stop).stdout, "", "told by the watcher");
  silent(await third["await-offer"]);
});

test("an offer is told by the watcher, once, when the Stop hook is 2 s late (#180)", async (t) => {
  const s = await sessionOn(t);
  await (await s.queue("w")).offer();
  let release!: () => void;
  const hooks = fire(s.d, "Stop", { stop_hook_active: false }, { stopAfter: new Promise<void>((resolve) => (release = resolve)) });
  let ended = false;
  void hooks["await-offer"].then(() => (ended = true));
  try {
    await until("the watcher has looked for the offer", () => ended || s.looks() > 0, undefined, 20);
    await delay(2_000);
  } finally {
    release();
  }
  assert.deepEqual(await tellers(hooks), ["await-offer"]);
});

test("the mark of an offer told lasts as long as the offer", async (t) => {
  const dir = tempDir("ll-await-", t);
  const sock = join(dir, "daemon.sock");
  const offer = { requestId: "req", offerToken: "off", offerExpiresAt: Date.now() + 600_000 };
  const marks: any[] = [];
  const server = createServer((socket) =>
    createInterface({ input: socket.on("error", () => {}) }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "hook_once" && params.occurrence) marks.push(params);
      const result = method === "pending" ? { offers: [offer], queue: [], held: [] } : { first: true };
      socket.write(JSON.stringify({ id, ok: true, result }) + "\n");
    }),
  );
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  onCleanup(t, () => server.close());
  const d = { env: { ...daemonEnv(dir), LOAD_LOCK_NO_SPAWN: "1" } } as unknown as DaemonHandle;
  assert.match((await fire(d, "Stop", {}, { ms: 500 }).stop).stdout, /"block"/);
  assert.equal(marks[0].occurrence, offer.offerToken);
  assert.ok(Date.now() + marks[0].ttlMs >= offer.offerExpiresAt, String(marks[0].ttlMs));
});

test("an offer that a wait of the session claims wakes nobody", async (t) => {
  const s = await sessionOn(t);
  const { offer, requestId } = await s.queue("w");
  const watcher = fire(s.d, "Stop")["await-offer"];
  await s.watching();
  const wait = s.wait(requestId);
  await s.waitBegun();
  await offer();
  assert.equal((await wait).code, 0);
  silent(await watcher);
});

test("a watcher outlives a restart of the daemon, and wakes its session", async (t) => {
  const s = await sessionOn(t);
  const { offer } = await s.queue("w");
  const watcher = fire(s.d, "Stop")["await-offer"];
  await s.watching();
  await s.d.stop();
  await s.d.respawn();
  await offer();
  assert.equal((await watcher).code, 2);
});

test("a watcher ends when the request is gone once the daemon has restarted", async (t) => {
  const s = await sessionOn(t);
  const { requestId } = await s.queue("w");
  const watcher = fire(s.d, "Stop", {}, { ms: 60_000 })["await-offer"];
  await s.watching();
  await s.d.stop();
  const journal = join(s.d.dir, "journal.json");
  writeFileSync(journal, readFileSync(journal, "utf8").replaceAll(requestId, "req_other").replaceAll(AGENT, "claude-code:other"));
  await s.d.respawn();
  silent(await watcher);
});

test("a watcher left by a killed Claude Code does not silence the session resumed from it", { skip: noProcess }, async (t) => {
  const s = await sessionOn(t);
  const { offer } = await s.queue("w");
  const left = fire(s.d, "Stop", {}, { as: inOtherHarness })["await-offer"];
  await s.watching();
  const resumed = fire(s.d, "SessionStart", { source: "resume" })["await-offer"];
  await s.watching(2);
  await offer();
  assert.deepEqual([(await left).code, (await resumed).code], [2, 2]);
});

test("after /clear, one watcher wakes the session", { skip: noProcess }, async (t) => {
  const s = await sessionOn(t);
  const { offer } = await s.queue("w");
  const watcher = fire(s.d, "Stop")["await-offer"];
  await s.watching();
  silent(await fire(s.d, "SessionStart", { session_id: "s2", source: "clear" })["await-offer"]);
  await offer();
  assert.equal((await watcher).code, 2);
});

test("a headless run of one prompt keeps no watcher; one fed by a stream, or a terminal session, does", { skip: noProcess }, async (t) => {
  const s = await sessionOn(t);
  const { offer } = await s.queue("w");
  const stop = (entrypoint: string, ...flags: string[]) =>
    fire(s.d, "Stop", {}, { ms: 8_000, as: (args) => inOtherHarness([...args, ...flags]), env: { CLAUDE_CODE_ENTRYPOINT: entrypoint } })["await-offer"];
  for (const [entrypoint, ...flags] of [["sdk-cli", "-p", "hi", "--output-format", "stream-json"], ["sdk-cli", "-cp", "hi"], ["sdk-cli", "hi"], ["", "-p", "hi"]]) {
    const from = Date.now();
    silent(await stop(entrypoint, ...flags));
    assert.ok(Date.now() - from < 8_000);
  }
  const waiting = [stop("sdk-cli", "-p", "--input-format", "stream-json"), stop("cli", "run", "mkdir", "-p", "build")];
  await s.watching(waiting.length);
  await offer();
  assert.deepEqual((await Promise.all(waiting)).map((r) => r.code), [2, 2]);
});

test("a daemon that cannot be reached, or no session id during a session, ends it at once and silently", async (t) => {
  const s = await sessionOn(t);
  silent(await fire(s.d, "Stop", { session_id: undefined, cwd: s.d.dir })["await-offer"]);
  await s.d.stop();
  silent(await fire(s.d, "Stop")["await-offer"]);
});
