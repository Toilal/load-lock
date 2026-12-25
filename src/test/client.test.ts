/** LLClient: its connection, its subscription across daemon restarts, and late answers. */
import { cliMainPath, daemonEnv, type DaemonHandle, daemonMainPath, daemonsIn, delay, onCleanup, runNode, setEnv, startDaemon, tempDir, trackChild, until, type CleanupScope } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { LLClient } from "../shared/client.js";
import { rawStatus } from "../shared/raw-hello.js";
import plugin from "../adapters/opencode/plugin.js";

const ACQ = (agentId: string, opKey = "op") => ({ agentId, opKey, reason: "test" });

function clientOf(d: DaemonHandle, t: CleanupScope): LLClient {
  const c = d.client();
  onCleanup(t, () => c.close());
  return c;
}

/** An agent holds the only permit and `waiter` is queued: returns what frees the permit, which offers it to `waiter`. */
async function queueBehindHolder(c: LLClient, waiter: string, extra: Record<string, unknown> = {}): Promise<() => Promise<unknown>> {
  const { entry } = await c.request("acquire", ACQ("holder"));
  const { state } = await c.request("acquire", { ...ACQ(waiter), ...extra });
  assert.equal(state, "queued");
  return () => c.request("release", { permitToken: entry.permitToken });
}

// -------------------------------------------------------------- subscription

test("watch: an offer of the daemon started after a restart is received, with its token", async (t) => {
  const d = await startDaemon(t);
  const watcher = clientOf(d, t);
  const events: any[] = [];
  await watcher.watch("*", (ev) => events.push(ev));
  await d.stop();
  await d.respawn();
  await until("subscribed again", () => events.filter((e) => e.type === "watch_started").length === 2);

  await (await queueBehindHolder(clientOf(d, t), "waiter"))();
  await until("offer received", () => events.some((e) => e.type === "offered"));
  assert.ok(events.find((e) => e.type === "offered").offerToken);
});

test("watch: every event missed while disconnected is delivered once, in order", async (t) => {
  const d = await startDaemon(t);
  const watcher = clientOf(d, t);
  const other = clientOf(d, t);
  const events: any[] = [];
  await watcher.watch("*", (ev) => events.push(ev));
  for (let i = 0; i < 3; i++) {
    const { entry } = await other.request("acquire", ACQ("before", `op${i}`));
    await other.request("release", { permitToken: entry.permitToken });
  }
  await until("events pushed", () => events.length === 7);
  events.length = 0;

  await d.stop();
  await d.respawn();
  await (await queueBehindHolder(other, "waiter"))();
  await until("subscribed again", () => events.some((e) => e.type === "offered"));
  await other.request("acquire", ACQ("last"));
  await until("live again", () => events.some((e) => e.targetAgent === "last"));

  const { events: all } = await other.request("events", { sinceEventId: 0 });
  const started = events.shift();
  assert.equal(started.type, "watch_started");
  assert.deepEqual(events.map((e) => e.id), all.map((e: any) => e.id));
  assert.ok(events.every((e) => e.event === true));
});

test("watch: subscribes once the daemon is reachable when the first connect fails", async (t) => {
  const dir = tempDir("ll-late-daemon-", t);
  const c = new LLClient({ socket: join(dir, "daemon.sock"), stateDir: dir, spawnDaemon: false });
  onCleanup(t, () => c.close());
  const events: any[] = [];
  const watching = c.watch("*", (ev) => events.push(ev));
  await assert.rejects(c.connect(), /not running/);
  const d = await startDaemon(t, dir);
  await watching;
  await clientOf(d, t).request("acquire", ACQ("a"));
  await until("event received", () => events.some((e) => e.type === "granted"));
});

test("watch: a stopped daemon stays stopped until a request, which starts one", async (t) => {
  const d = await startDaemon(t);
  setEnv({ LOAD_LOCK_DAEMON_BIN: daemonMainPath, LOAD_LOCK_NO_SPAWN: "0" }, t);
  const c = new LLClient({ socket: d.sock, stateDir: d.dir });
  onCleanup(t, () => c.close());
  let subscriptions = 0;
  await c.watch("*", (ev) => void (ev.type === "watch_started" && subscriptions++));
  await d.stop();
  await delay(1_500);
  assert.deepEqual(daemonsIn([d.dir]), []);
  await c.request("status");
  await until("subscribed again", () => subscriptions === 2);
});

test("watch: a subscription that waits for a daemon is made as soon as a request starts one (#156)", async (t) => {
  const dir = tempDir("ll-early-watch-", t);
  setEnv({ LOAD_LOCK_DAEMON_BIN: daemonMainPath, LOAD_LOCK_NO_SPAWN: "0" }, t);
  const c = new LLClient({ socket: join(dir, "daemon.sock"), stateDir: dir });
  onCleanup(t, () => c.close());
  let subscribed = false;
  const watching = c.watch("*", () => {}, { spawnDaemon: false }).then(() => (subscribed = true));
  await delay(2_000); // attempts at 0, 0.25, 0.75 and 1.75 s, then at 3.75 s
  assert.equal(subscribed, false);
  assert.deepEqual(daemonsIn([dir]), []);
  await c.request("status");
  const connectedAt = Date.now();
  await watching;
  assert.ok(Date.now() - connectedAt < 500, `${Date.now() - connectedAt} ms`);
});

test("client: a request made during a background reconnection starts the daemon", async (t) => {
  const dir = tempDir("ll-join-", t);
  setEnv({ LOAD_LOCK_DAEMON_BIN: daemonMainPath, LOAD_LOCK_NO_SPAWN: "0" }, t);
  const c = new LLClient({ socket: join(dir, "daemon.sock"), stateDir: dir });
  onCleanup(t, () => c.close());
  const background = assert.rejects((c as unknown as { reach(spawn: boolean): Promise<void> }).reach(false), /not running/);
  await c.request("hello");
  await background;
});

test("watch: a second subscription replaces the first", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  const events: any[] = [];
  await c.watch("*", () => assert.fail("replaced"));
  await c.watch("mine", (ev) => events.push(ev));
  await c.request("acquire", ACQ("other"));
  await c.request("acquire", ACQ("mine"));
  await until("own event received", () => events.some((e) => e.targetAgent === "mine" && e.type === "queued"));
  assert.ok(!events.some((e) => e.targetAgent === "other"));
});

test("watch: a refusal is reported, and close() ends a subscription still being made", async (t) => {
  const d = await startDaemon(t);
  await assert.rejects(clientOf(d, t).watch(7 as never, () => {}), { code: "invalid" });
  const dir = tempDir("ll-no-daemon-", t);
  const c = new LLClient({ socket: join(dir, "daemon.sock"), stateDir: dir, spawnDaemon: false });
  const watching = assert.rejects(c.watch("*", () => {}), { code: "unavailable" });
  await delay(800);
  const closedAt = Date.now();
  c.close();
  await watching;
  assert.ok(Date.now() - closedAt < 200, "without waiting for the next attempt");
});

test("events --follow: prints the backlog since the cursor, then follows across a restart", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  await queueBehindHolder(c, "waiter");
  const before = await c.request("events", { sinceEventId: 0 });
  const since = before.events[0].id;

  const child = trackChild(
    spawn(process.execPath, [cliMainPath, "events", "--follow", "--since", String(since)], {
      env: { ...d.env, LOAD_LOCK_NO_SPAWN: "1" },
      stdio: ["ignore", "pipe", "ignore"],
    }),
    t,
  );
  let stdout = "";
  child.stdout!.setEncoding("utf8").on("data", (s: string) => (stdout += s));
  const lines = (): any[] => stdout.split("\n").slice(0, -1).map((l) => JSON.parse(l));
  const subscriptions = (): number => lines().filter((l) => l.type === "watch_started").length;

  await until("following", () => subscriptions() === 1);
  assert.deepEqual(
    lines().map((l) => l.id),
    [...before.events.slice(1).map((e: any) => e.id), undefined],
  );
  await c.request("acquire", ACQ("live"));
  await until("live event printed", () => lines().some((l) => l.targetAgent === "live"));

  await d.stop();
  await d.respawn();
  await until("following again", () => subscriptions() === 2);
  await c.request("acquire", ACQ("restarted"));
  await until("event of the new daemon printed", () => lines().some((l) => l.targetAgent === "restarted"));
  assert.equal(child.exitCode, null);
});

test("opencode: the owner of an offer made while the plugin was disconnected is woken", async (t) => {
  const d = await startDaemon(t);
  setEnv({ LOAD_LOCK_STATE_DIR: d.dir, LOAD_LOCK_SOCKET: d.sock, LOAD_LOCK_NO_SPAWN: "1", TMPDIR: tempDir("ll-oc-", t) }, t);
  const tools = new Map<string, any>();
  const woken: { sessionID: string; text: string }[] = [];
  const dispose = await (plugin as any).setup({
    location: { directory: d.dir },
    tool: { transform: (edit: any) => edit({ namespace: () => {}, add: (tool: any) => tools.set(tool.name, tool.execute) }) },
    session: { hook: async () => {}, synthetic: async (m: any) => woken.push(m) },
    skill: { transform: () => {} },
  });
  onCleanup(t, () => dispose());
  await tools.get("status")({}, { sessionID: "ses_1" });

  await d.stop();
  await d.respawn();
  const c = clientOf(d, t);
  await (await queueBehindHolder(c, "ses_1"))();
  await until("session woken", () => woken.length > 0);
  const { offers } = await c.request("pending", { agentId: "ses_1" });
  assert.equal(woken[0].sessionID, "ses_1");
  assert.ok(woken[0].text.includes(`"${offers[0].offerToken}"`));
});

// ---------------------------------------------------------------- connection

/** A server handing each connection to `onConnection`, and a client of it. */
async function fakeDaemon(t: CleanupScope, onConnection: (sock: Socket, nth: number) => void) {
  const dir = tempDir("ll-fake-", t);
  const sock = join(dir, "daemon.sock");
  const accepted: Socket[] = [];
  const server = createServer((s) => {
    s.on("error", () => {});
    onConnection(s, accepted.push(s));
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  const client = new LLClient({ socket: sock, spawnDaemon: false });
  onCleanup(t, () => {
    client.close();
    for (const s of accepted) s.destroy();
    server.close();
  });
  return { client, accepted, dir };
}

const answer = (s: Socket, data: Buffer, result = {}): void =>
  void (s.writable && s.write(JSON.stringify({ id: JSON.parse(data.toString()).id, ok: true, result }) + "\n"));

for (const lost of ["before", "after"]) {
  test(`await-offer: the session key is taken once per connection (connection lost ${lost} the first watch_started)`, async (t) => {
    const cwd = tempDir("ll-await-", t);
    const asked: string[][] = [];
    const { dir } = await fakeDaemon(t, (s, nth) => {
      const methods: string[] = [];
      asked.push(methods);
      const send = (o: unknown): void => void (s.writable && s.write(JSON.stringify(o) + "\n"));
      const entry = { requestId: "req", cwd, pool: "heavy", opKey: "op" };
      let offers: object[] = [];
      const offer = { event: true, id: 10, type: "offered", offerToken: "off", entry };
      createInterface({ input: s }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        const name = params.hold ? "hold" : method;
        const before = methods.filter((m) => m === name).length;
        methods.push(name);
        if (name === "hook_once") send({ id, ok: true, result: { first: true } });
        else if (name === "hold") send({ id, ok: true, result: { first: before === 0 } });
        else if (method === "pending") send({ id, ok: true, result: { offers, queue: offers.length ? [] : [entry], held: [] } });
        else if (method === "events" && before === 0) send({ id, ok: false, error: { code: "internal", message: "busy" } });
        else if (method === "events") send({ id, ok: true, result: { events: [], latestEventId: 9, epoch: 1 } });
        else if (nth === 1 && lost === "before") s.destroy();
        else {
          send({ event: true, type: "watch_started", latestEventId: 9, epoch: 1 });
          send({ id, ok: true, result: {} });
          if (nth === 1) s.end();
          else if (lost === "before" || before === 1) 
            setTimeout(() => {
              offers = [{ ...entry, offerToken: "off" }];
              send(offer);
            }, 300);
        }
      });
    });
    const r = await runNode([cliMainPath, "hook", "claude-code", "await-offer"], {
      env: { ...daemonEnv(dir), LOAD_LOCK_AWAIT_MS: "8000" },
      input: JSON.stringify({ session_id: "s1", cwd }),
    });
    assert.equal(r.code, 2);
    assert.deepEqual(asked.map((methods) => methods.filter((m) => m === "hold").length), [1, 1]);
  });
}

test("client: half a line of a dropped connection does not spoil the next one", async (t) => {
  const { client } = await fakeDaemon(t, (s, nth) =>
    s.on("data", (data) => (nth === 1 ? s.end('{"id":1,"ok":tr') : answer(s, data))),
  );
  await assert.rejects(client.request("status"), { code: "unavailable" });
  assert.deepEqual(await client.request("status", {}, { timeoutMs: 2_000 }), {});
});

/** `line` cut inside its first 🔒. */
function cutInCharacter(line: string): [Buffer, Buffer] {
  const bytes = Buffer.from(line);
  const cut = bytes.indexOf("🔒") + 2;
  return [bytes.subarray(0, cut), bytes.subarray(cut)];
}

test("client: a character whose bytes come in two chunks is returned as sent (#50)", async (t) => {
  const { client, accepted } = await fakeDaemon(t, () => {});
  await client.connect();
  const first = client.request("hello");
  const second = client.request("status");
  await until("the connection is accepted", () => accepted.length === 1);
  const [head, tail] = cutInCharacter('{"id":2,"ok":true,"result":{"cwd":"/tmp/été 🔒"}}\n');
  // The first answer tells that the client has read the half character sent with it.
  accepted[0]!.write(Buffer.concat([Buffer.from('{"id":1,"ok":true,"result":{}}\n'), head]));
  await first;
  accepted[0]!.write(tail);
  assert.deepEqual(await second, { cwd: "/tmp/été 🔒" });
});

test("rawStatus: a character whose bytes come in two chunks is returned as sent (#50)", async (t) => {
  const [head, tail] = cutInCharacter('{"id":1,"ok":true,"result":{"cwd":"/tmp/été 🔒"}}\n');
  const { dir } = await fakeDaemon(t, (s) =>
    s.once("data", () => {
      s.write(head);
      void delay(100).then(() => s.write(tail));
    }),
  );
  assert.deepEqual(await rawStatus(join(dir, "daemon.sock")), { cwd: "/tmp/été 🔒" });
});

for (const [when, close] of [
  ["without an answer", (s: Socket) => s.once("data", () => s.end())],
  ["in the middle of its answer", (s: Socket) => s.once("data", () => s.end('{"id":1,'))],
] as const) {
  test(`rawStatus: a daemon that closes the connection ${when} is not waited for (#120)`, async (t) => {
    const { dir } = await fakeDaemon(t, (s) => void close(s));
    assert.equal(await Promise.race([rawStatus(join(dir, "daemon.sock"), 10_000), delay(3_000).then(() => "still waiting")]), null);
  });
}

test("client: onDisconnect fires once for a socket that closes after an error", async (t) => {
  const { client } = await fakeDaemon(t, () => {});
  let fired = 0;
  client.onDisconnect(() => fired++);
  await client.connect();
  const sock = (client as unknown as { sock: Socket }).sock;
  const closed = new Promise((resolve) => sock.once("close", resolve));
  sock.destroy(new Error("reset"));
  await closed;
  assert.equal(fired, 1);
});

test("client: one connection at most, and none once closed", async (t) => {
  const { client, accepted } = await fakeDaemon(t, (s) => s.on("data", (data) => answer(s, data)));
  await client.connect();
  await client.connect();
  await client.request("status");
  assert.equal(accepted.length, 1);

  client.close();
  const connecting = client.connect();
  client.close();
  const again = client.request("status");
  await assert.rejects(connecting, /closed/);
  assert.deepEqual(await again, {}, "a request after close() connects anew");
  client.close();
  await until("every connection ended", () => accepted.every((s) => s.destroyed || s.readableEnded));
});

// -------------------------------------------------------------- late answers

for (const [method, params, timeoutMs] of [
  ["status", { waitMs: 60_000 }, 20_000],
  ["acquire", ACQ("a"), 20_000],
  ["acquire", { ...ACQ("a"), waitMs: 5_000 }, 20_000],
  ["acquire", { ...ACQ("a"), waitMs: 60_000 }, 70_000],
  ["acquire", { ...ACQ("a"), waitMs: 2 ** 31 }, 610_000],
] as const) {
  test(`client: ${method} with waitMs ${"waitMs" in params ? params.waitMs : "unset"} is given ${timeoutMs} ms to answer`, async (t) => {
    const { client } = await fakeDaemon(t, () => {});
    await client.connect();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let settled = false;
    const request = assert.rejects(client.request(method, params), /timeout/).finally(() => (settled = true));
    await new Promise(setImmediate);
    t.mock.timers.tick(timeoutMs - 1);
    await new Promise(setImmediate);
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    await request;
  });
}

/** Time out an `acquire` that `d` answers only once `afterTimeout` is done. */
async function timeOutAcquire(d: DaemonHandle, c: LLClient, afterTimeout: () => void = () => {}): Promise<void> {
  await c.connect();
  d.child.kill("SIGSTOP");
  try {
    await assert.rejects(c.request("acquire", ACQ("late"), { timeoutMs: 100 }), /timeout/);
    afterTimeout();
  } finally {
    d.child.kill("SIGCONT");
  }
}

const eventsOf = async (c: LLClient, agent: string): Promise<string[]> =>
  (await c.request("events", { sinceEventId: 0 })).events.filter((e: any) => e.targetAgent === agent).map((e: any) => e.type);

test("acquire: a permit granted after the client timed out is released", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  await timeOutAcquire(d, c);
  await until("released", async () => (await eventsOf(c, "late")).includes("released"));
  assert.equal((await c.request("status")).pools[0].used, 0);
});

test("acquire: a request queued after the client timed out is cancelled", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  await c.request("acquire", ACQ("holder"));
  await timeOutAcquire(d, c);
  await until("cancelled", async () => (await eventsOf(c, "late")).includes("cancelled"));
});

for (const known of [true, false]) {
  test(`acquire: a wait that timed out ends at once, and its request ${known ? "keeps its turn when it was already queued" : "is cancelled"}`, async (t) => {
    const d = await startDaemon(t);
    const c = clientOf(d, t);
    const { entry } = await c.request("acquire", ACQ("holder"));
    if (known) await c.request("acquire", ACQ("late"));
    await assert.rejects(c.request("acquire", { ...ACQ("late"), waitMs: 10_000 }, { timeoutMs: 100 }), /timeout/);
    for (let i = 0; i < 2; i++) await c.request("hello");
    assert.deepEqual(await eventsOf(c, "late"), known ? ["queued"] : ["queued", "cancelled"]);
    await c.request("release", { permitToken: entry.permitToken });
    assert.deepEqual(await eventsOf(c, "late"), known ? ["queued", "offered"] : ["queued", "cancelled"]);
  });
}

test("acquire: an offer claimed after the client timed out is offered again", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  await (await queueBehindHolder(c, "late"))();
  await timeOutAcquire(d, c);
  for (let i = 0; i < 2; i++) await c.request("hello");
  assert.deepEqual(await eventsOf(c, "late"), ["queued", "offered", "claimed", "offered"]);
});

test("acquire: a late grant is kept when the client has asked again since", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  let again: Promise<any> | undefined;
  await timeOutAcquire(d, c, () => (again = c.request("acquire", ACQ("late"))));
  assert.equal((await again).state, "granted");
  assert.deepEqual(await eventsOf(c, "late"), ["granted"]);
});

test("acquire: a late answer gives back no permit the agent already had", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  const { entry } = await c.request("acquire", ACQ("late"));
  await c.request("mark_started", { permitToken: entry.permitToken });
  await timeOutAcquire(d, c);
  await c.request("hello");
  assert.deepEqual(await eventsOf(c, "late"), ["granted", "started"]);
});

test("acquire: a request that two calls timed out on is given back", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  await c.connect();
  d.child.kill("SIGSTOP");
  try {
    await assert.rejects(c.request("acquire", ACQ("late"), { timeoutMs: 100 }), /timeout/);
    await assert.rejects(c.request("acquire", ACQ("late"), { timeoutMs: 100 }), /timeout/);
  } finally {
    d.child.kill("SIGCONT");
  }
  await until("released", async () => (await eventsOf(c, "late")).includes("released"));
  assert.deepEqual(await eventsOf(c, "late"), ["granted", "released"]);
});

/** `client`, connected, makes a request whose time is up when `expire` is called. */
function requestUntilExpired(client: LLClient, method: string, params: Record<string, unknown>) {
  const { setTimeout } = globalThis;
  let expire!: () => void;
  globalThis.setTimeout = ((fn: () => void) => void (expire = fn)) as unknown as typeof setTimeout;
  try {
    return { answer: client.request(method, params), expire };
  } finally {
    globalThis.setTimeout = setTimeout;
  }
}

/** Two clients of one agent blocked on one `acquire`; the calls of those in `lost` time out before the permit is free. */
async function grantedTogether(t: CleanupScope, lost: number[]) {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  const { entry } = await c.request("acquire", ACQ("holder"));
  const clients = [clientOf(d, t), clientOf(d, t)];
  const calls = [];
  for (const client of clients) {
    await client.connect();
    calls.push(requestUntilExpired(client, "acquire", { ...ACQ("me", "build"), waitMs: 5_000 }));
    await client.request("hello");
  }
  for (const i of lost) {
    const rejected = assert.rejects(calls[i].answer, /timeout/);
    calls[i].expire();
    await rejected;
  }
  for (const client of [...clients, ...clients]) await client.request("hello");
  await c.request("release", { permitToken: entry.permitToken });
  const granted = await Promise.all(calls.filter((_, i) => !lost.includes(i)).map(({ answer }) => answer));
  return { c, granted };
}

for (const [lost, which] of [[0, "first"], [1, "second"]] as const) {
  test(`acquire: a permit granted to two clients stays held when the ${which} timed out`, async (t) => {
    const { c, granted } = await grantedTogether(t, [lost]);
    assert.equal(granted[0].state, "granted");
    await c.request("start_job", { permitToken: granted[0].entry.permitToken, pid: process.pid });
    assert.deepEqual(await eventsOf(c, "me"), ["queued", "offered", "claimed", "started"]);
  });
}

test("acquire: a request two clients waited for is cancelled once both timed out", async (t) => {
  const { c } = await grantedTogether(t, [0, 1]);
  assert.deepEqual(await eventsOf(c, "me"), ["queued", "cancelled"]);
});

test("acquire: a request given up is not cancelled while another client waits for it", async (t) => {
  const d = await startDaemon(t);
  const [c, waiting] = [clientOf(d, t), clientOf(d, t)];
  const { entry } = await c.request("acquire", ACQ("holder"));
  const abort = new AbortController();
  const givenUp = assert.rejects(waiting.request("acquire", { ...ACQ("late"), waitMs: 5_000 }, { signal: abort.signal }), { name: "AbortError" });
  await waiting.request("hello");
  const second = c.request("acquire", { ...ACQ("late"), waitMs: 4_000 });
  await c.request("hello");
  abort.abort();
  await givenUp;
  for (let i = 0; i < 2; i++) await waiting.request("hello");
  assert.equal((await c.request("pending", { agentId: "late" })).queue.length, 1, "the request waits for the second call");
  await c.request("release", { permitToken: entry.permitToken });
  assert.equal((await second).state, "granted");
  assert.deepEqual(await eventsOf(c, "late"), ["queued", "offered", "claimed"]);
});

for (const how of ["timed out", "was aborted"]) test(`claim: a permit claimed after the call ${how} is ${how === "timed out" ? "kept" : "offered again"}`, async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  await (await queueBehindHolder(c, "waiter"))();
  const { offerToken } = (await c.request("pending", { agentId: "waiter" })).offers[0];
  d.child.kill("SIGSTOP");
  try {
    const abandoned = c.request("claim", { offerToken }, how === "timed out" ? { timeoutMs: 100 } : { signal: AbortSignal.timeout(100) });
    await assert.rejects(abandoned, /timeout/);
  } finally {
    d.child.kill("SIGCONT");
  }
  await c.request("hello");
  await c.request("hello");
  const { offers, held } = await c.request("pending", { agentId: "waiter" });
  if (how === "timed out") return assert.deepEqual([offers.length, held.length], [0, 1]);
  assert.deepEqual(await eventsOf(c, "waiter"), ["queued", "offered", "claimed", "offered"]);
  assert.deepEqual([offers.length, held.length], [1, 0]);
  assert.equal((await c.request("claim", { offerToken: offers[0].offerToken })).state, "granted");
});

test("client: a call whose signal is already aborted is not sent", async (t) => {
  const received: string[] = [];
  const { client } = await fakeDaemon(t, (s) => s.on("data", (data) => (received.push(JSON.parse(data.toString()).method), answer(s, data))));
  await assert.rejects(client.request("acquire", ACQ("a"), { signal: AbortSignal.abort() }), { name: "AbortError" });
  await client.request("status");
  assert.deepEqual(received, ["status"]);
});

test("acquire: nothing is given back to a daemon that does not count the calls", async (t) => {
  const received: string[] = [];
  let late = () => {};
  const { client } = await fakeDaemon(t, (s) =>
    s.on("data", (data) => {
      const { method } = JSON.parse(data.toString());
      received.push(method);
      if (method === "acquire") late = () => answer(s, data, { state: "granted", entry: { requestId: "r", agentId: "a", permitToken: "p" } });
      else answer(s, data);
    }),
  );
  await assert.rejects(client.request("acquire", ACQ("a"), { timeoutMs: 50 }), /timeout/);
  late();
  await client.request("status");
  await client.request("status");
  assert.deepEqual(received, ["acquire", "status", "status"]);
});

test("acquire: a grant is received after a wait of more than 20 s", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  await c.request("configure", { expectedVersion: 1, changes: { maxWaitMs: 60_000 }, reason: "long waits", author: "test" });
  const { entry } = await c.request("acquire", ACQ("holder"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = c.request("acquire", { ...ACQ("waiter"), waitMs: 60_000 });
  await c.request("hello");
  t.mock.timers.tick(59_000);
  await c.request("release", { permitToken: entry.permitToken });
  assert.equal((await waiting).state, "granted");
});

// --------------------------------------------- clients gone before the answer

test("acquire: a permit granted once every client that asked is gone is released", async (t) => {
  const d = await startDaemon(t);
  const c = clientOf(d, t);
  const gone = [clientOf(d, t), clientOf(d, t)];
  for (const client of [c, ...gone]) await client.connect();
  d.child.kill("SIGSTOP");
  try {
    for (const client of gone) {
      await assert.rejects(client.request("acquire", ACQ("late"), { timeoutMs: 100 }), /timeout/);
      client.close();
    }
  } finally {
    d.child.kill("SIGCONT");
  }
  await until("released", async () => {
    return (await eventsOf(c, "late")).at(-1) === "released";
  });
  assert.equal((await c.request("status")).pools[0].used, 0);
  assert.deepEqual((await c.request("stats")).operations, [], "nobody used it");
});
