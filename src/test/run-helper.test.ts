/**
 * End-to-end tests for the `load-lock run` helper: separate CLI processes
 * (independent OS processes, as a real agent would spawn them) against a real
 * daemon; exit codes and automatic release semantics.
 */
import { type CleanupScope, cliMainPath, daemonEnv, type DaemonHandle, delay, onCleanup, runCli, setEnv, spawnSleep, startDaemon, tempDir, terminate, trackChild, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { basename, dirname, join, relative } from "node:path";
import { Daemon } from "../core/daemon.js";
import { LLClient } from "../shared/client.js";
import type { PoolStatus } from "../shared/protocol.js";
import { recogniseJob } from "../shared/recognise.js";

const posix = { skip: process.platform === "win32" ? "POSIX signals" : false };

async function connected(t: CleanupScope, d: DaemonHandle): Promise<LLClient> {
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.connect();
  return c;
}

const poolOf = async (c: LLClient): Promise<PoolStatus> => (await c.request("status")).pools[0];

/** Takes the whole pool; returns the permit. */
async function fill(c: LLClient): Promise<string> {
  const res = await c.request("acquire", { agentId: "holder", opKey: "hold", reason: "hold" });
  assert.equal(res.state, "granted");
  return res.entry.permitToken;
}

/**
 * A socket in front of the daemon of `d`; `intercept` answers a request itself, or drops the connection, before or after
 * the daemon gets it. "drop unread": the daemon has written an answer that the client never gets.
 */
<<<<<<< HEAD
async function proxied(t: CleanupScope, d: Pick<DaemonHandle, "dir" | "sock" | "env">, intercept: (method: string) => { error: object } | "drop" | "drop once done" | "drop unread" | undefined | Promise<undefined>, name = "proxy.sock"): Promise<Pick<DaemonHandle, "env">> {
=======
async function proxied(t: CleanupScope, d: DaemonHandle, intercept: (method: string) => { error: object } | { ok: true; result: object } | "drop" | "drop once done" | "drop unread" | undefined | Promise<undefined>, name = "proxy.sock"): Promise<Pick<DaemonHandle, "env">> {
>>>>>>> origin/main
  const path = join(d.dir, name);
  const proxy = createServer((from) => {
    const to = connect(d.sock);
    to.pipe(from);
    from.on("data", async (data) => {
      const { id, method } = JSON.parse(String(data));
      const answer = await intercept(method);
      if (answer === undefined) to.write(data);
      else if (answer === "drop") from.destroy();
      else if (answer === "drop once done") {
        to.write(data);
        setTimeout(() => from.destroy(), 200);
      } else if (answer === "drop unread") {
        to.unpipe(from);
        to.once("data", () => from.destroy()).resume();
        to.write(data);
      }
      else from.write(JSON.stringify({ id, ok: false, ...answer }) + "\n");
    });
    from.on("close", () => to.destroy());
    for (const s of [from, to]) s.on("error", () => {});
  });
  onCleanup(t, () => proxy.close());
  await once(proxy.listen(path), "listening");
  return { env: { ...d.env, LOAD_LOCK_SOCKET: path } };
}

test("run: success and failure propagate exit codes and auto-release", async (t) => {
  const d = await startDaemon(t);
  try {
    const ok = await runCli(d, ["run", "--reason", "build", "--op-key", "ok1", "--", "sh", "-c", "echo heavy-done"]);
    assert.equal(ok.code, 0, `stdout: ${ok.stdout}\nstderr: ${ok.stderr}`);
    assert.ok(ok.stdout.includes("heavy-done"));
    const bad = await runCli(d, ["run", "--reason", "build", "--op-key", "bad1", "--", "sh", "-c", "exit 3"]);
    assert.equal(bad.code, 3, "the job's exit code propagates");
    // both permits auto-released
    const c = d.client();
    await c.connect();
    const st = (await c.request("status", {})) as any;
    assert.equal(st.pools[0].holders.length, 0);
    assert.equal(st.pools[0].used, 0);
    c.close();
  } finally {
    await d.stop();
  }
});

test("run: exits 68 (queued) while another process holds the permit; FIFO continuation", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  try {
    await c.connect();
    // a holder that keeps the permit for ~2s, in a SEPARATE process
    const holder = runCli(d, ["run", "--reason", "hold", "--op-key", "hold1", "--wait-ms", "0", "--", "sleep", "2"]);
    await (async () => {
      // wait until the holder actually holds
      for (let i = 0; i < 50; i++) {
        const st = (await c.request("status", {})) as any;
        if (st.pools[0].holders.length === 1) return;
        await delay(100);
      }
      throw new Error("holder did not acquire");
    })();
    const queued = await runCli(d, ["run", "--reason", "second", "--op-key", "q1", "--wait-ms", "0", "--", "true"]);
    assert.equal(queued.code, 68, "queued run exits 68 instead of blocking forever");
    assert.equal((await holder).code, 0);
    // after the holder finishes, capacity is free again
    const st2 = (await c.request("status", {})) as any;
    assert.equal(st2.pools[0].holders.length, 0);
  } finally {
    await d.stop();
  }
});

test("decline: CLI declines an offer and capacity passes on; heartbeat renews a lease", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  try {
    await c.connect();
    // A holds; B queues; release A -> B is offered.
    const acqA = await runCli(d, ["acquire", "--agent", "agentA", "--op-key", "a1", "--reason", "hold", "--json"]);
    assert.equal(acqA.code, 0);
    const aPermit = (JSON.parse(acqA.stdout) as any).entry.permitToken;
    const acqB = await runCli(d, ["acquire", "--agent", "agentB", "--op-key", "b1", "--reason", "waiter", "--json"]);
    assert.equal(acqB.code, 68);
    const bReqId = (JSON.parse(acqB.stdout) as any).entry.requestId;
    await c.request("release", { permitToken: aPermit });
    const pend = (await c.request("pending", { agentId: "agentB" })) as any;
    assert.equal(pend.offers.length, 1, "B holds an offer after A releases");
    const offer = pend.offers[0].offerToken;

    // The new CLI command declines it explicitly.
    const dec = await runCli(d, ["decline", "--offer", offer, "--json"]);
    assert.equal(dec.code, 0, `decline stdout: ${dec.stdout}\nstderr: ${dec.stderr}`);
    assert.equal((JSON.parse(dec.stdout) as any).ok, true);
    const st = (await c.request("status", {})) as any;
    assert.equal(st.pools[0].used, 0, "declined offer frees the reserved capacity");
    assert.equal(st.pools[0].paused.length, 1, "B's request is paused after declining");

    // rejoin (already covered) puts B back; instead exercise heartbeat: A
    // claims a fresh permit and marks it started (untracked lease), then the
    // CLI heartbeat command renews the lease under an explicit agent id.
    const acqC = await runCli(d, ["acquire", "--agent", "agentA", "--op-key", "a2", "--reason", "untracked", "--json"]);
    assert.equal(acqC.code, 0, `reacquire stdout: ${acqC.stdout}`);
    const cPermit = (JSON.parse(acqC.stdout) as any).entry.permitToken;
    await runCli(d, ["mark-started", "--permit", cPermit, "--json"]);
    const leaseOfA = async () => (await c.request("pending", { agentId: "agentA" })).held[0].leaseDeadline;
    const lease = await leaseOfA();
    const hb = await runCli(d, ["heartbeat", "--agent", "agentA", "--json"]);
    assert.equal(hb.code, 0, `heartbeat stdout: ${hb.stdout}\nstderr: ${hb.stderr}`);
    assert.equal((JSON.parse(hb.stdout) as any).ok, true);
    assert.ok((await leaseOfA())! > lease!, "the lease ends later after the heartbeat");
    await c.request("release", { permitToken: cPermit });

    // B rejoins and cleans up its paused request.
    await runCli(d, ["rejoin", "--id", bReqId, "--agent", "agentB", "--json"]);
    const dec2 = (await c.request("pending", { agentId: "agentB" })) as any;
    const newOffer = dec2.offers[0]?.offerToken;
    assert.ok(newOffer, "B is offered again after rejoin");
    await runCli(d, ["claim", "--offer", newOffer, "--agent", "agentB", "--json"]);
    assert.equal(((await c.request("pending", { agentId: "agentB" })) as any).held.length, 1);
  } finally {
    await d.stop();
  }
});

test("claim, cancel, rejoin: the CLI acts as its own agent, and cancel --admin on any request", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const session = (id: string) => ({ env: { ...d.env, CLAUDE_CODE_SESSION_ID: id } });
  const permit = await fill(c);
  const { entry } = await c.request("acquire", { agentId: "claude-code:owner", opKey: "K", reason: "test" });
  const id = entry.requestId;
  const refused = async (args: string[]) => {
    const r = await runCli(session("other"), args);
    assert.equal(r.code, 69, r.stdout);
    assert.match(r.stderr, /belongs to another agent, not to "claude-code:other"/);
  };

  await refused(["cancel", "--id", id]);
  await c.request("release", { permitToken: permit });
  const [offer] = (await c.request("pending", { agentId: "claude-code:owner" })).offers;
  await refused(["claim", "--offer", offer.offerToken]);
  await c.request("decline", { offerToken: offer.offerToken });
  await refused(["rejoin", "--id", id]);

  const rejoined = await runCli(session("owner"), ["rejoin", "--id", id]);
  assert.equal(rejoined.code, 0, rejoined.stderr);
  assert.equal((await runCli(session("owner"), ["claim", "--offer", JSON.parse(rejoined.stdout).entry.offerToken])).code, 0);
  assert.equal((await runCli(session("other"), ["cancel", "--id", id, "--admin"])).code, 0);
  assert.equal((await poolOf(c)).used, 0);
});

test("wait: bounded blocking offer-watcher for scriptable flows", async (t) => {
  const d: DaemonHandle = await startDaemon(t);
  const c = d.client();
  try {
    await c.connect();
    // A holds; B queues (as a separate CLI process for realism)
    const acqA = await runCli(d, ["acquire", "--agent", "agentA", "--op-key", "a1", "--reason", "hold", "--json"]);
    assert.equal(acqA.code, 0);
    const aPermit = (JSON.parse(acqA.stdout) as any).entry.permitToken;
    const acqB = await runCli(d, ["acquire", "--agent", "agentB", "--op-key", "b1", "--reason", "waiter", "--json"]);
    assert.equal(acqB.code, 68);
    const bReqId = (JSON.parse(acqB.stdout) as any).entry.requestId;

    // waiter watches for its offer in a separate process
    const waiter = runCli(d, ["wait", "--id", bReqId, "--agent", "agentB", "--timeout", "8000", "--json"]);
    await delay(300);
    await c.request("release", { permitToken: aPermit });
    const w = await waiter;
    assert.equal(w.code, 0, `waiter stdout: ${w.stdout}\nstderr: ${w.stderr}`);
    const permit = (JSON.parse(w.stdout) as any).permit_token;
    assert.ok(permit, "wait prints the claimed permit token");
    // clean up: release B
    const rel = await runCli(d, ["release", "--permit", permit, "--json"]);
    assert.equal(rel.code, 0);
  } finally {
    await d.stop();
  }
});

test("run: a command of any length runs, and the daemon is told what it is, never its values", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const words = Array.from({ length: 6 }, () => "f".repeat(100_000));
  for (const command of [["true"], ["true", ...words], ["true", ...words, "other"]]) {
    const r = await runCli(d, ["run", "--", ...command]);
    assert.equal(r.code, 0, r.stderr);
  }
  const { events } = (await c.request("events", { sinceEventId: 0 })) as any;
  const reasons = events.filter((e: any) => e.type === "granted").map((e: any) => e.entry.reason);
  assert.equal(reasons.length, 3);
  assert.equal(reasons[0], "true", "a command without a value is shown as it is");
  for (const long of reasons.slice(1)) {
    assert.match(long, /^(?:true …|shell command).{0,200} #[0-9a-f]{6}$/);
  }
  assert.notEqual(reasons[1], reasons[2], "commands that start alike are told apart");
});

test("run: the permit comes from LOAD_LOCK_PERMIT when --permit is absent, and the job does not see it", async (t) => {
  const d = await startDaemon(t);
  const acquire = async (key: string): Promise<string> =>
    JSON.parse((await runCli(d, ["acquire", "--op-key", key, "--reason", "r"])).stdout).entry.permitToken;
  const print = ["--", "sh", "-c", 'echo "[${LOAD_LOCK_PERMIT-unset}]"'];
  const run = (permit: string, flags: string[] = []) => runCli({ env: { ...d.env, LOAD_LOCK_PERMIT: permit } }, ["run", ...flags, ...print]);

  // The pool has one slot: a run that took another permit would be queued.
  const fromEnv = await run(await acquire("env"), ["--wait-ms", "0"]);
  assert.deepEqual([fromEnv.code, fromEnv.stdout], [0, "[unset]\n"], fromEnv.stderr);
  const { pools } = JSON.parse((await runCli(d, ["status", "--json"])).stdout);
  assert.equal(pools[0].holders.length, 0, "the permit is released");

  const fromFlag = await run("prm_other", ["--permit", await acquire("flag")]);
  assert.deepEqual([fromFlag.code, fromFlag.stdout], [0, "[unset]\n"], fromFlag.stderr);

  const empty = await run("");
  assert.deepEqual([empty.code, empty.stdout], [64, ""]);
  assert.match(empty.stderr, /LOAD_LOCK_PERMIT is empty/);
});

const PERMIT_COMMANDS = [["release"], ["mark-started"], ["attach-pid", "--pid", String(process.pid)]];

test("a daemon started by a command on a permit does not see LOAD_LOCK_PERMIT", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  for (const command of [["run", "--", "true"], ...PERMIT_COMMANDS]) {
    const dir = tempDir("ll-run-env-", t);
    const env = daemonEnv(dir);
    await runCli({ env: { ...env, LOAD_LOCK_PERMIT: "prm_unknown" } }, command);
    const { pid } = JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8"));
    const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
    assert.ok(environ.includes(dir));
    assert.ok(!environ.includes("LOAD_LOCK_PERMIT"), command[0]);
  }
});

test("release, mark-started, attach-pid: the permit comes from LOAD_LOCK_PERMIT when --permit is absent", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const phase = async () => (await c.request("status")).pools[0].holders[0]?.phase;
  const after: Record<string, string | undefined> = { release: undefined, "mark-started": "running_untracked", "attach-pid": "running_tracked" };
  for (const command of PERMIT_COMMANDS) {
    const [name] = command;
    const run = (permit: string | undefined, ...flags: string[]) =>
      runCli({ env: { ...d.env, ...(permit === undefined ? {} : { LOAD_LOCK_PERMIT: permit }) } }, [...command, ...flags]);
    for (const by of ["variable", "flag"]) {
      const { permitToken } = (await c.request("acquire", { agentId: "a", opKey: `${name} ${by}`, reason: "r" })).entry;
      for (const [wrong, message] of [
        [await run(undefined), /--permit <token> or LOAD_LOCK_PERMIT required/],
        [await run(""), /LOAD_LOCK_PERMIT is empty/],
        [await run(permitToken, "--permit="), /--permit is empty/],
      ] as const) {
        assert.equal(wrong.code, 64, `${name}: ${wrong.stderr}`);
        assert.match(wrong.stderr, message);
      }
      assert.equal(await phase(), "claimed", `${name}: nothing was done`);
      const r = await (by === "variable" ? run(permitToken) : run("prm_other", "--permit", permitToken));
      assert.equal(r.code, 0, `${name} by ${by}: ${r.stderr}`);
      assert.equal(await phase(), after[name], `${name} by ${by}`);
      await c.request("release", { permitToken });
    }
  }
});

test("run: a request paused by a missed offer is not run, and the output names rejoin", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const { config } = await c.request("get_config");
  await c.request("configure", { expectedVersion: config.version, changes: { offerTimeoutMs: 1_000 }, reason: "test", author: "test" });
  const permit = await fill(c);
  const ran = join(d.dir, "ran");
  const run = ["run", "--agent", "me", "--op-key", "K", "--wait-ms", "0", "--", `echo x > '${ran}'`];
  const queued = await runCli(d, run);
  assert.equal(queued.code, 68, queued.stderr);
  await c.request("release", { permitToken: permit });
  await until("the offer expires", async () => (await poolOf(c)).paused.length === 1);
  const id = (await poolOf(c)).paused[0].requestId;

  const again = await runCli(d, run);
  assert.equal(again.code, 68, again.stderr);
  assert.equal(again.stdout, "");
  assert.ok(again.stderr.includes(`load-lock rejoin --id ${id} --agent 'me'\n`), again.stderr);
  assert.ok(again.stderr.includes(`load-lock wait --id ${id} --agent 'me'\n`), again.stderr);
  assert.equal(existsSync(ran), false);

  assert.equal((await runCli(d, ["rejoin", "--id", id, "--agent", "me"])).code, 0);
  const turn = await runCli(d, ["wait", "--id", id, "--agent", "me"]);
  const token = JSON.parse(turn.stdout).permit_token;
  assert.equal((await runCli(d, ["run", "--permit", token, "--", `echo x > '${ran}'`])).code, 0);
  assert.equal(existsSync(ran), true);
});

test("run: a queued request stays only when --op-key names it, its id and the next commands on stderr", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  await fill(c);
  const anonymous = await runCli(d, ["run", "--wait-ms", "0", "--", "true"]);
  assert.equal(anonymous.code, 68, anonymous.stderr);
  assert.match(anonymous.stderr, /request was cancelled\. Give it an --op-key/);
  assert.deepEqual((await poolOf(c)).queue, []);

  const named = await runCli(d, ["run", "--op-key", "K", "--wait-ms", "0", "--", "true"]);
  assert.equal(named.code, 68, named.stderr);
  const { queue } = await poolOf(c);
  assert.equal(queue.length, 1);
  const id = queue[0].requestId;
  assert.match(named.stderr, new RegExp(`queued at position 1 \\(request ${id}\\)`));
  assert.ok(named.stderr.includes(`load-lock wait --id ${id} --agent '${queue[0].agentId}'\n`), named.stderr);
  const elsewhere = { env: { ...d.env, CLAUDE_CODE_SESSION_ID: "another" } };
  assert.equal((await runCli(elsewhere, ["cancel", "--id", id, "--agent", queue[0].agentId])).code, 0, "accepted from another session");
  assert.match(named.stderr, /load-lock run --permit <permit_token> -- <cmd>/);
  assert.equal(anonymous.stdout + named.stdout, "");
});

test("run: --no-queue on a busy pool exits 68 without queueing", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  await fill(c);
  const ran = join(d.dir, "ran");
  const res = await runCli(d, ["run", "--no-queue", "--op-key", "K", "--", `echo x > '${ran}'`]);
  assert.equal(res.code, 68, res.stderr);
  assert.match(res.stderr, /pool "heavy" is busy and --no-queue was given/);
  assert.equal(existsSync(ran), false);
  const { events } = await c.request("events", { sinceEventId: 0 });
  assert.deepEqual(events.filter((e: { type: string }) => e.type === "queued"), []);

  const { entry } = await c.request("acquire", { agentId: "me", opKey: "K", reason: "asked earlier" });
  const start = Date.now();
  const again = await runCli(d, ["run", "--no-queue", "--agent", "me", "--op-key", "K", "--", "true"]);
  assert.ok(again.stderr.includes(`request ${entry.requestId}`), again.stderr);
  assert.ok(Date.now() - start < 4_000, "no wait for a request already queued");
});

test("acquire: exits 0 with a permit only, 68 when queued, paused or denied", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const acquire = async (...flags: string[]) => {
    const { code, stdout } = await runCli(d, ["acquire", "--agent", "me", "--op-key", "K", "--reason", "test", ...flags]);
    return [code, JSON.parse(stdout).state];
  };
  const permitToken = await fill(c);
  assert.deepEqual(await acquire("--no-queue"), [68, "denied"]);
  assert.deepEqual((await poolOf(c)).queue, []);
  assert.deepEqual(await acquire(), [68, "queued"]);
  await c.request("release", { permitToken });
  const { offers } = await c.request("pending", { agentId: "me" });
  await c.request("decline", { offerToken: offers[0].offerToken });
  assert.deepEqual(await acquire(), [68, "paused"]);
  await c.request("cancel", { requestId: offers[0].requestId });
  assert.deepEqual(await acquire("--no-queue"), [0, "granted"]);
});

test("run: a permit held for the same --op-key is used while claimed, refused once it runs a job", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const acquire = () => c.request("acquire", { agentId: "me", opKey: "K", reason: "test" });
  const run = (command: string) => runCli(d, ["run", "--agent", "me", "--op-key", "K", "--", command]);
  await acquire();
  assert.equal((await run("exit 4")).code, 4);
  assert.deepEqual((await poolOf(c)).holders, []);

  const { entry } = await acquire();
  await c.request("start_job", { permitToken: entry.permitToken, pid: process.pid });
  const ran = join(d.dir, "ran");
  const refused = await run(`echo x > '${ran}'`);
  assert.equal(refused.code, 69, refused.stderr);
  assert.ok(refused.stderr.includes(`load-lock wait --job ${entry.requestId}`), refused.stderr);
  assert.equal(existsSync(ran), false);
  assert.equal((await poolOf(c)).holders.length, 1);
  await c.request("release", { permitToken: entry.permitToken });

  await c.request("mark_started", { permitToken: (await acquire()).entry.permitToken });
  assert.match((await run("true")).stderr, /load-lock pending --agent 'me' shows its permit token/);
});

test("run: a failed final release is a warning, the exit code is the command's", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const flaky = await proxied(t, d, (method) => (method === "release" ? "drop" : undefined));
  for (const code of [0, 3]) {
    const res = await runCli(flaky, ["run", "--", `exit ${code}`]);
    assert.equal(res.code, code, res.stderr);
    assert.match(res.stderr, /warning: the command ended but its permit could not be released/);
    await until("the sweep releases the permit", async () => (await poolOf(c)).holders.length === 0);
  }
});

test("run: a command that cannot start leaves no permit on a daemon without permit_info", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const old = await proxied(t, d, (method) =>
    method === "permit_info" ? { error: { code: "invalid", message: `unknown method "${method}"` } } : undefined,
  );
  const res = await runCli(old, ["run", "--", join(d.dir, "missing"), "arg"]);
  assert.equal(res.code, 127, res.stderr);
  assert.deepEqual((await poolOf(c)).holders, []);
});

test("run: a job that could not be associated leaves no permit", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const flaky = await proxied(t, d, (method) => (method === "start_job" ? "drop" : undefined));
  const res = await runCli(flaky, ["run", "--", "sleep 30"]);
  assert.equal(res.code, 69, res.stderr);
  assert.deepEqual((await poolOf(c)).holders, []);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`run: ${signal} reaches the running command, whose exit code is the run's`, posix, async (t) => {
    const d = await startDaemon(t);
    const c = await connected(t, d);
    const script = `trap 'echo got ${signal}; kill $!; exit 7' ${signal.slice(3)}; sleep 60 & echo ready; wait`;
    const run = trackChild(spawn(process.execPath, [cliMainPath, "run", "--", script], { env: d.env, stdio: ["ignore", "pipe", "inherit"] }), t);
    let stdout = "";
    run.stdout!.setEncoding("utf8").on("data", (s) => (stdout += s));
    await until("the command runs under its permit", async () => stdout.includes("ready") && (await poolOf(c)).holders[0]?.phase === "running_tracked", 10_000, 20);
    run.kill(signal);
    const [code] = await once(run, "close");
    assert.deepEqual([code, stdout], [7, `ready\ngot ${signal}\n`]);
    assert.deepEqual((await poolOf(c)).holders, []);
  });
}

/** Runs `load-lock run ...flags` and signals it while it waits for the answer of the daemon. */
async function interrupted(t: CleanupScope, d: DaemonHandle, flags: string[], socket?: string): Promise<{ code: number | null; stderr: string }> {
  let asked = false;
  const { env } = await proxied(t, d, (method) => {
    asked ||= method === "acquire";
    return undefined;
  }, socket);
  const run = trackChild(
    spawn(process.execPath, [cliMainPath, "run", "--agent", "me", "--wait-ms", "10000", ...flags, "--", "true"], { env, stdio: ["ignore", "ignore", "pipe"] }),
    t,
  );
  let stderr = "";
  run.stderr!.setEncoding("utf8").on("data", (s) => (stderr += s));
  await until("the run waits", () => asked, 10_000, 20);
  run.kill("SIGTERM");
  const [code] = await once(run, "close");
  return { code, stderr };
}

for (const [flags, message] of [[[], /^SIGTERM received; the command was not started$/], [["--op-key", "K"], /^queued at position 1/]] as const) {
  test(`run: --status-file tells of a signal received before the command starts (${flags.length ? "--op-key" : "generated key"})`, posix, async (t) => {
    const d = await startDaemon(t);
    await fill(await connected(t, d));
    const file = join(d.dir, "status.json");
    assert.equal((await interrupted(t, d, ["--status-file", file, ...flags])).code, 143);
    const { message: said, ...rest } = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(rest, { started: false, code: "interrupted" });
    assert.match(said, message);
  });
}

test("run: a signal received while waiting cancels a request with a generated key", posix, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const permit = await fill(c);
  assert.equal((await interrupted(t, d, [])).code, 143);
  assert.deepEqual((await poolOf(c)).queue, []);
  await c.request("release", { permitToken: permit });
  assert.equal((await poolOf(c)).used, 0);
});

test("run: a signal received while waiting leaves a request named by --op-key in its place", posix, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  await fill(c);
  const { entry } = await c.request("acquire", { agentId: "me", opKey: "K", reason: "asked earlier" });
  const res = await interrupted(t, d, ["--op-key", "K"]);
  assert.equal(res.code, 143);
  assert.ok(res.stderr.includes(`load-lock wait --id ${entry.requestId}`), res.stderr);
  assert.equal((await poolOf(c)).queue[0].requestId, entry.requestId);
});

test("run: a signal received before the request of a heavy permit is sent leaves nothing behind (#40)", posix, async (t) => {
  for (const flags of [[], ["--op-key", "K"]]) {
    const d = await startDaemon(t);
    const c = await connected(t, d);
    await c.request("configure", { expectedVersion: 1, changes: { pools: { heavy: { capacity: 2 } } }, reason: "r", author: "t" });
    let run: ReturnType<typeof spawn>;
    // The answers of a suspended daemon come all at once.
    const { env } = await proxied(t, d, (method) => {
      if (method !== "hello") return undefined;
      d.child.kill("SIGSTOP");
      run.kill("SIGTERM");
      setTimeout(() => d.child.kill("SIGCONT"), 500);
      return undefined;
    });
    run = trackChild(spawn(process.execPath, [cliMainPath, "run", "--weight", "2", ...flags, "--", "true"], { env, stdio: "ignore" }), t);
    const [code] = await once(run, "close");
    assert.equal(code, 143);
    const { used, queue } = await poolOf(c);
    assert.deepEqual([used, queue], [0, []], flags.join(" "));
  }
});

test("run: a connection lost while asking cancels a generated request, and keeps a named one", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  await fill(c);
  const flaky = await proxied(t, d, (method) => (method === "acquire" ? "drop once done" : undefined));
  const anonymous = await runCli(flaky, ["run", "--", "true"]);
  assert.equal(anonymous.code, 70, anonymous.stderr);
  assert.deepEqual((await poolOf(c)).queue, []);
  const named = await runCli(flaky, ["run", "--op-key", "K", "--", "true"]);
  assert.equal(named.code, 70, named.stderr);
  const { queue } = await poolOf(c);
  assert.equal(queue.length, 1);
  assert.ok(named.stderr.includes(`load-lock wait --id ${queue[0].requestId}`), named.stderr);
});

/** Shortens the 20 s that a run waits for the answer of its `acquire`, its first call. */
const IMPATIENT = `--import=data:text/javascript,${encodeURIComponent("const wait = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...args) => { if (ms === 20000) { globalThis.setTimeout = wait; ms = 500; } return wait(fn, ms, ...args); };")}`;

/** A daemon whose answer to `acquire` comes with the next one once `lateMs` have passed, or alone then. */
async function lateToAcquire(t: CleanupScope, d: DaemonHandle, lateMs: number, onAcquire = () => {}): Promise<Pick<DaemonHandle, "env">> {
  const path = join(d.dir, "late.sock");
  const proxy = createServer((from) => {
    const to = connect(d.sock);
    const held: Buffer[] = [];
    let late = false;
    from.on("data", (data) => {
      to.write(data);
      if (!String(data).includes('"method":"acquire"')) return;
      onAcquire();
      setTimeout(() => {
        late = true;
        if (held.length) from.write(Buffer.concat(held));
      }, lateMs).unref();
    });
    to.on("data", (data) => (late ? from.write(data) : held.push(data)));
    from.on("close", () => to.destroy());
    for (const s of [from, to]) s.on("error", () => {});
  });
  onCleanup(t, () => proxy.close());
  await once(proxy.listen(path), "listening");
  return { env: { ...d.env, LOAD_LOCK_SOCKET: path, NODE_OPTIONS: IMPATIENT } };
}

test("run: an acquire answered too late names only a request that stays in the queue (#104)", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  await fill(c);
  const late = await lateToAcquire(t, d, 1_500);
  const file = join(d.dir, "status.json");
  const run = () => runCli(late, ["run", "--agent", "me", "--op-key", "K", "--wait-ms", "0", "--status-file", file, "--", "true"]);

  const alone = await run();
  assert.equal(alone.code, 70, alone.stderr);
  assert.match(alone.stderr, /timeout waiting for daemon response to acquire\n.*not started.*nothing is left .*run it again/);
  assert.doesNotMatch(alone.stderr, /load-lock wait/);
  assert.deepEqual((await poolOf(c)).queue, []);
  const { message, ...status } = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(status, { started: false, code: "unavailable" });
  assert.match(message, /nothing is left/);

  const { entry } = await c.request("acquire", { agentId: "me", opKey: "K", reason: "asked earlier" });
  const shared = await run();
  assert.equal(shared.code, 70, shared.stderr);
  assert.ok(shared.stderr.includes(`load-lock wait --id ${entry.requestId}`), shared.stderr);
  assert.deepEqual((await poolOf(c)).queue.map((e) => e.requestId), [entry.requestId]);
});

test("run: an acquire answered too late tells of the permit already held for its --op-key (#104)", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const late = await lateToAcquire(t, d, 1_500);
  const run = () => runCli(late, ["run", "--agent", "me", "--op-key", "K", "--wait-ms", "0", "--", "true"]);
  const { entry } = await c.request("acquire", { agentId: "me", opKey: "K", reason: "taken earlier" });

  const claimed = await run();
  assert.equal(claimed.code, 70, claimed.stderr);
  assert.ok(claimed.stderr.includes(`permit already held for its --op-key (request ${entry.requestId}) stays: run it again`), claimed.stderr);

  await c.request("start_job", { permitToken: entry.permitToken, pid: process.pid });
  const running = await run();
  assert.equal(running.code, 70, running.stderr);
  assert.ok(running.stderr.includes(`do not start it again; sleep until it finishes: load-lock wait --job ${entry.requestId}`), running.stderr);
  assert.doesNotMatch(running.stderr, /nothing is left|run it again/);
  assert.deepEqual((await poolOf(c)).holders.map((h) => h.requestId), [entry.requestId]);
});

test("run: an acquire that is never answered leaves a request whose state is told unknown (#104)", async (t) => {
  const d = await startDaemon(t);
  await fill(await connected(t, d));
  const res = await runCli(await lateToAcquire(t, d, 60_000), ["run", "--agent", "me", "--op-key", "K", "--wait-ms", "0", "--", "true"]);
  assert.equal(res.code, 70, res.stderr);
  assert.match(res.stderr, /state of its request is unknown.*load-lock pending --agent 'me'/);
  assert.doesNotMatch(res.stderr, /load-lock wait/);
});

test("run: a signal during a call that is never answered tells that the state of the request is unknown (#104)", posix, async (t) => {
  const d = await startDaemon(t);
  await fill(await connected(t, d));
  const file = join(d.dir, "status.json");
  let run: ReturnType<typeof spawn>;
  const { env } = await lateToAcquire(t, d, 60_000, () => run.kill("SIGTERM"));
  run = trackChild(spawn(process.execPath, [cliMainPath, "run", "--agent", "me", "--op-key", "K", "--status-file", file, "--", "true"], { env, stdio: ["ignore", "ignore", "pipe"] }), t);
  let stderr = "";
  run.stderr!.setEncoding("utf8").on("data", (s) => (stderr += s));
  const [code] = await once(run, "close");
  assert.equal(code, 143, stderr);
  assert.match(stderr, /state of its request is unknown.*load-lock pending --agent 'me'/);
  const { message, ...status } = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(status, { started: false, code: "interrupted" });
  assert.match(message, /is unknown/);
});

test("run: a signal just before the acquire times out names no request that is then cancelled (#104)", posix, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  await fill(c);
  let run: ReturnType<typeof spawn>;
  const { env } = await lateToAcquire(t, d, 1_500, () => run.kill("SIGTERM"));
  run = trackChild(spawn(process.execPath, [cliMainPath, "run", "--agent", "me", "--op-key", "K", "--wait-ms", "0", "--", "true"], { env, stdio: ["ignore", "ignore", "pipe"] }), t);
  let stderr = "";
  run.stderr!.setEncoding("utf8").on("data", (s) => (stderr += s));
  const [code] = await once(run, "close");
  assert.equal(code, 143, stderr);
  assert.doesNotMatch(stderr, /load-lock wait/);
  assert.deepEqual((await poolOf(c)).queue, []);
});

test("run: a lost association gives back a permit granted to the run, not one taken before it", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const flaky = await proxied(t, d, (method) => (method === "start_job" ? "drop" : undefined));
  const run = () => runCli(flaky, ["run", "--agent", "me", "--op-key", "K", "--", "sleep 30"]);
  assert.equal((await run()).code, 69);
  assert.deepEqual((await poolOf(c)).holders, []);
  const released = (await c.request("events")).events.find((e: any) => e.type === "released");
  assert.deepEqual([released.outcome, released.detail], [undefined, "given back: no command started under it"], "no failure of the command");
  assert.equal((await runCli(flaky, ["run", "--agent", "me", "--", "sleep 30"])).code, 69);
  assert.deepEqual((await c.request("stats")).operations, [], "nor a permit that work was done under");

  const { entry } = await c.request("acquire", { agentId: "me", opKey: "K", reason: "taken earlier" });
  await delay(5);
  assert.equal((await run()).code, 69);
  assert.deepEqual((await poolOf(c)).holders.map((h) => [h.requestId, h.phase]), [[entry.requestId, "claimed"]]);
});

/** Answers with the permit of a second call of the agent for "K", made once the run has its own. */
function toldToo(c: LLClient): { join: () => Promise<undefined>; permit: () => string } {
  let token = "";
  return {
    join: async () => {
      token ||= (await c.request("acquire", { agentId: "me", opKey: "K", reason: "same operation" })).entry.permitToken;
      return undefined;
    },
    permit: () => token,
  };
}

/** The other call has the permit and can use it; once given up in turn, nobody has it. */
async function keptForTheOther(c: LLClient, permitToken: string): Promise<void> {
  assert.deepEqual((await poolOf(c)).holders.map((h) => h.phase), ["claimed"]);
  assert.equal((await c.request("permit_info", { permitToken })).startable, true);
  assert.equal((await c.request("release", { permitToken, givenUp: true })).releasedNow, true, "the run is not counted any more");
}

test("run: giving up leaves the permit to another call of its --op-key that was told of it (#145)", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const other = toldToo(c);
  const flaky = await proxied(t, d, (method) => (method === "permit_info" ? other.join() : method === "start_job" ? "drop" : undefined));
  const res = await runCli(flaky, ["run", "--agent", "me", "--op-key", "K", "--", "sleep 30"]);
  assert.equal(res.code, 69, res.stderr);
  await keptForTheOther(c, other.permit());
});

test("run: a command that cannot start leaves the permit to another call of its --op-key (#145)", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const other = toldToo(c);
  const shared = await proxied(t, d, (method) => (method === "permit_info" ? other.join() : undefined));
  const res = await runCli(shared, ["run", "--agent", "me", "--op-key", "K", "--", join(d.dir, "missing"), "arg"]);
  assert.equal(res.code, 127, res.stderr);
  assert.match(res.stderr, /cannot start command: .*; its request stays, as another call asked for it\n.*as another call may use it/);
  await keptForTheOther(c, other.permit());

  const alone = await runCli(d, ["run", "--agent", "me", "--op-key", "K", "--", join(d.dir, "missing"), "arg"]);
  assert.match(alone.stderr, /the permit was released/);
  assert.deepEqual((await poolOf(c)).holders, []);
});

test("run: an acquire answered too late is counted once, and leaves the permit to another call (#145)", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const other = toldToo(c);
  const late = await lateToAcquire(t, d, 1_500, () => void setTimeout(other.join, 200));
  const res = await runCli(late, ["run", "--agent", "me", "--op-key", "K", "--wait-ms", "0", "--", "true"]);
  assert.equal(res.code, 70, res.stderr);
  assert.match(res.stderr, /the permit of its --op-key .* stays, as another call may use it.*load-lock pending --agent 'me'/);
  assert.doesNotMatch(res.stderr, /run it again to use it/);
  await keptForTheOther(c, other.permit());
});

for (const shared of [true, false]) {
  test(`run: a connection lost before the answer ${shared ? "leaves the permit to another call" : "releases a permit nobody else was told of"} (#145)`, async (t) => {
    const d = await startDaemon(t);
    const c = await connected(t, d);
    const other = toldToo(c);
    const flaky = await proxied(t, d, (method) => (method === "acquire" ? "drop unread" : method === "pending" && shared ? other.join() : undefined));
    const res = await runCli(flaky, ["run", "--agent", "me", "--op-key", "K", "--", "true"]);
    assert.equal(res.code, 70, res.stderr);
    if (shared) await keptForTheOther(c, other.permit());
    else assert.deepEqual((await poolOf(c)).holders, []);
  });
}

test("run: a command that cannot start tells how to follow the request that an earlier run queued (#145)", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const holder = await fill(c);
  const run = (...cmd: string[]) => runCli(d, ["run", "--agent", "me", "--op-key", "K", "--wait-ms", "0", "--", ...cmd]);
  assert.equal((await run("true")).code, 68);
  await c.request("release", { permitToken: holder });
  const res = await run(join(d.dir, "missing"), "arg");
  assert.equal(res.code, 127, res.stderr);
  const [{ requestId }] = (await c.request("pending", { agentId: "me" })).offers;
  assert.ok(res.stderr.includes(`request ${requestId} has an offer`) && res.stderr.includes(`load-lock wait --id ${requestId} --agent 'me'`), res.stderr);
  assert.equal((await run("true")).code, 0, "the corrected command runs under it");
});

test("run: a permit given back while an earlier call still waits for it is offered to that call (#145)", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const holder = await fill(c);
  const { entry } = await c.request("acquire", { agentId: "me", opKey: "K", reason: "asked earlier" });
  const flaky = await proxied(t, d, (method) => {
    if (method === "acquire") setTimeout(() => void c.request("release", { permitToken: holder }), 300);
    return method === "permit_info" ? { error: { code: "unavailable", message: "gone" } } : undefined;
  });
  const res = await runCli(flaky, ["run", "--agent", "me", "--op-key", "K", "--wait-ms", "10000", "--", "true"]);
  assert.notEqual(res.code, 0);
  const { offers, held } = await c.request("pending", { agentId: "me" });
  assert.deepEqual([offers.map((o: any) => o.requestId), held], [[entry.requestId], []]);
});

for (const [name, flags] of [["blocked", []], ["not blocked", ["--wait-ms", "0"]]] as const) {
  test(`run: gone before a stalled daemon reads its acquire, a generated request is cancelled and a named one stays (${name}, #146)`, posix, async (t) => {
    const d = await startDaemon(t);
    const c = await connected(t, d);
    await fill(c);
    const eventsOf = async (opKey: RegExp) =>
      (await c.request("events")).events.filter((e: any) => opKey.test(e.entry?.opKey ?? "")).map((e: any) => e.type);
    d.child.kill("SIGSTOP");
    try {
      const gone = await Promise.all([interrupted(t, d, [...flags], "a.sock"), interrupted(t, d, [...flags, "--op-key", "K"], "b.sock")]);
      for (const { code, stderr } of gone) {
        assert.equal(code, 143, stderr);
        assert.match(stderr, /state of its request is unknown/);
      }
    } finally {
      d.child.kill("SIGCONT");
    }
    await until("the generated request is cancelled", async () => (await eventsOf(/^run\//)).at(-1) === "cancelled", 5_000, 20);
    await until("the named request is read", async () => (await eventsOf(/^K$/)).length > 0, 5_000, 20);
    await delay(300);
    assert.deepEqual((await poolOf(c)).queue.map((e) => e.opKey), ["K"]);
  });
}

test("run: --status-file says whether the command started, and why not", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const file = join(d.dir, "status.json");
  const status = () => JSON.parse(readFileSync(file, "utf8"));
  const run = (args: string[], via: Pick<DaemonHandle, "env"> = d) => {
    writeFileSync(file, "left by another run");
    return runCli(via, ["run", "--agent", "me", "--status-file", file, ...args]);
  };
  const refused = async (exit: number, code: string, message: RegExp, args: string[], via?: Pick<DaemonHandle, "env">, started = false) => {
    const r = await run(args, via);
    const { message: said, ...rest } = status();
    assert.deepEqual([r.code, rest], [exit, { started, code }], r.stderr);
    assert.match(said, message);
    assert.ok(r.stderr.includes(said), r.stderr);
  };
  const permitOf = async (opKey: string): Promise<string> => (await c.request("acquire", { agentId: "me", opKey, reason: "test" })).entry.permitToken;

  for (const exit of [0, 65, 69]) {
    assert.equal((await run(["--", `echo 'load-lock: permit already in use' >&2; exit ${exit}`])).code, exit);
    assert.deepEqual(status(), { started: true, exitCode: exit });
  }

  await refused(64, "usage", /missing command/, []);
  await refused(64, "usage", /unknown flag --nope/, ["--nope", "--", "true"]);
  await refused(65, "invalid", /unknown pool/, ["--pool", "missing", "--", "true"]);
  await refused(127, "cannot_start", /cannot start command/, ["--", join(d.dir, "missing"), "arg"]);
  await refused(69, "stale_token", /permit no longer startable/, ["--permit", "prm_unknown", "--", "true"]);

  const permit = await permitOf("K");
  await c.request("mark_started", { permitToken: permit });
  await refused(69, "wrong_state", /permit already in use/, ["--permit", permit, "--", "true"]);
  await refused(69, "wrong_state", /same --op-key/, ["--op-key", "K", "--", "true"]);
  await refused(68, "busy", /--no-queue was given/, ["--no-queue", "--", "true"]);
  await refused(68, "busy", /its request was cancelled/, ["--wait-ms", "0", "--", "true"]);
  await refused(68, "queued", /queued at position 1/, ["--op-key", "Q", "--wait-ms", "0", "--", "true"]);
  await c.request("release", { permitToken: permit });
  await c.request("decline", { offerToken: (await c.request("pending", { agentId: "me" })).offers[0].offerToken });
  await refused(68, "paused", /is paused/, ["--op-key", "Q", "--wait-ms", "0", "--", "true"]);

  const lost = await proxied(t, d, (method) => (method === "start_job" ? { error: { code: "stale_token", message: "gone" } } : undefined));
  await refused(69, "stale_token", /had started and was killed/, ["--", "sleep 30"], lost, true);

  let seen: unknown;
  const warned = await proxied(t, d, (method) => (method === "start_job" ? ((seen = status()), { ok: true, result: { entry: { requestId: "r" }, warning: "too much" } }) : undefined), "warned.sock");
  const warnedRun = run(["--", "sleep 0.5; exit 3"], warned);
  await until("the warning", () => readFileSync(file, "utf8").includes('"warning"'));
  assert.deepEqual([seen, status()], [{ started: true, tracked: false }, { started: true, warning: "too much" }]);
  assert.match((await warnedRun).stderr, /load-lock: warning: too much/);
  assert.deepEqual(status(), { started: true, exitCode: 3, warning: "too much" });
  await d.stop();
  await refused(70, "unavailable", /./, ["--", "true"], { env: { ...d.env, LOAD_LOCK_NO_SPAWN: "1" } });
});

/** A daemon of this process, which sweeps only when told to. */
async function sweptByHand(t: CleanupScope) {
  setEnv({ LOAD_LOCK_LOWER_PRIORITY: "off" }, t);
  const dir = tempDir("ll-swept-", t);
  const sock = join(dir, "daemon.sock");
  const daemon = new Daemon({ stateDir: dir, socket: sock, sweepMs: 60_000 });
  onCleanup(t, () => daemon.stop());
  await daemon.start();
  const c = new LLClient({ socket: sock, stateDir: dir, spawnDaemon: false });
  onCleanup(t, () => c.close());
  await c.connect();
  return { dir, sock, env: daemonEnv(dir), c, sweep: () => (daemon as unknown as { sweep: () => void }).sweep(), held: () => daemon.machine.heldEntries().length };
}

test("AC-2: a command that a sweep finds gone before its runner tells its end is learnt with its exit code (#212)", async (t) => {
  const d = await sweptByHand(t);
  const held: number[] = [];
  const late = await proxied(t, d, async (method) => {
    if (method !== "release") return undefined;
    d.sweep();
    held.push(d.held());
    return undefined;
  });
  for (const [code, notLearnt] of [[0, undefined], [3, "ended_early"]] as const) {
    const command = `exit ${code}`;
    assert.equal((await runCli(late, ["run", "--cwd", d.dir, "--", command])).code, code);
    const [ended] = (await d.c.request("explain_job", { job: recogniseJob(command, d.dir) })).history;
    assert.deepEqual([ended.exitCode, ended.notLearnt], [code, notLearnt]);
  }
  assert.deepEqual([held, d.held()], [[1, 1], 0]);
});

test("AC-3, AC-4: the first sweep that finds a job gone releases its permit, the next one when its runner has not told its end (#212)", async (t) => {
  const d = await sweptByHand(t);
  const heldAfterSweeps = async (start: (permitToken: string, pid: number) => Promise<unknown>) => {
    const permitToken = await fill(d.c);
    const child = spawnSleep(30, t, true);
    await start(permitToken, child.pid!);
    d.sweep();
    await terminate(child, "SIGKILL");
    return [0, 1].map(() => (d.sweep(), d.held()));
  };
  const started = (permitToken: string, pid: number) => d.c.request("start_job", { permitToken, pid, pgid: pid });
  assert.deepEqual(await heldAfterSweeps(started), [1, 0], "a runner that is gone too");
  assert.deepEqual(await heldAfterSweeps((permitToken, pid) => d.c.request("attach_pid", { permitToken, pid })), [0, 0], "attach_pid");
  const told = async (permitToken: string, pid: number) => {
    await started(permitToken, pid);
    await d.c.request("command_exited", { permitToken, exitCode: 0 });
  };
  assert.deepEqual(await heldAfterSweeps(told), [0, 0], "an exit code already told");
});

test("run: --status-file gives the exit code of the command before its background processes end (#129)", posix, async (t) => {
  const d = await startDaemon(t);
  const file = join(d.dir, "status.json");
  const go = join(d.dir, "go");
  // A daemon that has not answered yet does not delay it.
  const slow = await proxied(t, d, (method) => (method === "start_job" ? until("the exit code is written", () => /exitCode/.test(readFileSync(file, "utf8"))).then(() => undefined) : undefined));
  const run = runCli(slow, ["run", "--agent", "me", "--status-file", file, "--", `(while [ ! -e '${go}' ]; do sleep 0.02; done) >/dev/null 2>&1 & exit 3`]);
  await until("the exit code is written", () => existsSync(file) && /exitCode/.test(readFileSync(file, "utf8")), 15_000, 20);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { started: true, exitCode: 3, tracked: false });
  writeFileSync(go, "");
  assert.equal((await run).code, 3);
});

test("run: --capture leaves the output in a file that the status file names, but its own messages on stderr (#142)", posix, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const file = join(d.dir, "status.json");
  const jobs = join(d.dir, "jobs");
  const status = () => JSON.parse(readFileSync(file, "utf8"));
  const run = (args: string[], via: Pick<DaemonHandle, "env"> = d) => runCli(via, ["run", "--agent", "me", "--status-file", file, "--capture", ...args]);

  const r = await run(["--", `while [ ! -s '${file}' ]; do sleep 0.02; done; cp '${file}' '${file}.first'; echo out; echo err >&2; kill -TERM $$`]);
  const { outputFile, pid, ...rest } = status();
  assert.deepEqual([r.code, r.stdout, rest], [143, "", { started: true, exitCode: 143 }]);
  assert.match(r.stderr, /command killed by SIGTERM/);
  assert.deepEqual(JSON.parse(readFileSync(`${file}.first`, "utf8")), { started: true, outputFile, pid });
  assert.equal(dirname(outputFile), jobs);
  assert.equal(statSync(outputFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(outputFile, "utf8"), "out\nerr\n");
  rmSync(outputFile);

  assert.equal((await run(["--", join(d.dir, "missing"), "arg"])).code, 127);
  assert.equal(status().outputFile, undefined);
  assert.deepEqual(readdirSync(jobs), [], "nothing is left of a command that does not start");

  const lost = await proxied(t, d, (method) => (method === "start_job" ? { error: { code: "stale_token", message: "gone" } } : undefined));
  assert.equal((await run(["--", "sleep 30"], lost)).code, 69);
  assert.deepEqual([status().code, readdirSync(jobs)], ["stale_token", [basename(status().outputFile)]], "the file is named");
  await until("the permit is free", async () => (await poolOf(c)).holders.length === 0);

  const gone = join(d.dir, "gone");
  mkdirSync(gone);
  const unnamed = await runCli(d, ["run", "--agent", "me", "--status-file", join(gone, "s"), "--capture", "--", `while [ ! -s '${gone}/s' ]; do sleep 0.02; done; rm -r '${gone}'; echo kept`]);
  const [, named] = /cannot write the status file: .*; the output of the command is in (.*)\n/.exec(unnamed.stderr)!;
  assert.equal(readFileSync(named, "utf8"), "kept\n");

  const alone = await runCli(d, ["run", "--capture", "--", "true"]);
  assert.equal(alone.code, 64);
  assert.match(alone.stderr, /--capture needs --status-file/);

  rmSync(jobs, { recursive: true });
  writeFileSync(jobs, "mine");
  const passed = await run(["--", "echo out; exit 3"]);
  assert.deepEqual([passed.code, passed.stdout, status()], [3, "out\n", { started: true, exitCode: 3 }], "no file can be made");
});

test("run: a --status-file that cannot be written is refused before anything starts", async (t) => {
  const d = await startDaemon(t);
  const ran = join(d.dir, "ran");
  const pipe = join(d.dir, "pipe");
  spawnSync("mkfifo", [pipe]);
  for (const [flag, message] of [[`--status-file=${join(d.dir, "missing", "status")}`, /cannot write --status-file/], [`--status-file=${existsSync(pipe) ? pipe : d.dir}`, /is not a regular file/], ["--status-file=", /--status-file is empty/]] as const) {
    const r = await runCli(d, ["run", flag, "--", `echo x > '${ran}'`]);
    assert.equal(r.code, 64, r.stderr);
    assert.match(r.stderr, message);
  }
  assert.equal(existsSync(ran), false);
});

test("run: the request records the directory of --cwd, made absolute", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  mkdirSync(join(d.dir, "wt"));
  await fill(c);
  const res = await runCli(d, ["run", "--cwd", relative(process.cwd(), join(d.dir, "wt")), "--op-key", "K", "--wait-ms", "0", "--", "true"]);
  assert.equal(res.code, 68, res.stderr);
  assert.equal((await poolOf(c)).queue[0].cwd, join(d.dir, "wt"));
  assert.ok(res.stderr.includes(`--permit <permit_token> --cwd '${join(d.dir, "wt")}' -- <cmd>`), res.stderr);
});
