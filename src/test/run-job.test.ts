/**
 * Commands run under a permit: the same contract on the MCP server, the
 * OpenCode plugin and the CLI, against a real daemon and real processes.
 */
import { type CleanupScope, cliMainPath, type DaemonHandle, delay, isRunning, onCleanup, runCli, spawnSleep, startDaemon, tempDir, trackChild, until } from "./testutil.js";
import { connectMcp, openCodeTools } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LLClient } from "../shared/client.js";
import { ProtocolError } from "../shared/protocol.js";
import { JobStartError, jobStatusResult, type PermitJob, startJobUnderPermit, stopJob } from "../shared/run-job.js";

const posix = { skip: process.platform === "win32" ? "POSIX process groups" : false };

type Answer = Record<string, any>;

const adapters: Record<string, (t: CleanupScope, d: DaemonHandle) => Promise<(name: string, input: unknown) => Promise<Answer>>> = {
  mcp: async (t, d) => {
    const c = await connectMcp(t, d);
    return async (name, input) => {
      const res = await c.callTool({ name, arguments: input as Record<string, unknown> });
      return { ...JSON.parse((res.content as any)[0].text), isError: res.isError };
    };
  },
  opencode: openCodeTools,
};

async function connected(t: CleanupScope, d: DaemonHandle): Promise<LLClient> {
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.connect();
  return c;
}

async function acquire(c: LLClient, opKey: string): Promise<string> {
  const res = await c.request("acquire", { agentId: "agent", opKey, reason: "test" });
  assert.equal(res.state, "granted");
  return res.entry.permitToken;
}

const holders = async (c: LLClient): Promise<any[]> => (await c.request("status")).pools[0].holders;

/** A command whose shell exits at once, leaving a process that runs until killed. */
function backgrounding(t: CleanupScope, left = "sleep 60"): { command: string; pid: () => number } {
  const file = join(tempDir("ll-bg-", t), "pid");
  const pid = () => Number(readFileSync(file, "utf8"));
  onCleanup(t, () => {
    try {
      if (existsSync(file) && isRunning(pid())) process.kill(pid(), "SIGKILL");
    } catch {
      /* reaped since the check */
    }
  });
  return { command: `${left} >/dev/null 2>&1 & echo $! > '${file}'`, pid };
}

/** The same daemon, as one that does not know permit_info. */
function withoutPermitInfo(real: LLClient): LLClient {
  const old = Object.create(real) as LLClient;
  old.request = ((method: string, params: Record<string, unknown>) =>
    method === "permit_info"
      ? Promise.reject(new ProtocolError("invalid", `unknown method "${method}"`))
      : real.request(method, params)) as LLClient["request"];
  return old;
}

for (const [name, open] of Object.entries(adapters)) {
  test(`${name}: a cwd that does not exist is reported, the permit released, the server alive`, async (t) => {
    const d = await startDaemon(t);
    const [c, call] = [await connected(t, d), await open(t, d)];
    const missing = join(d.dir, "missing");
    const res = await call("run_with_permit", { permit_token: await acquire(c, "cwd"), command: "true", cwd: missing });
    assert.match(res.error, /cannot start command: ENOENT/);
    assert.ok(res.error.includes(missing), res.error);
    if (name === "mcp") assert.equal(res.isError, true);
    assert.deepEqual(await holders(c), []);
    assert.equal((await call("status", {})).pools[0].pool, "heavy");
  });

  test(`${name}: no command starts under an unknown permit, nor under one in use`, async (t) => {
    const d = await startDaemon(t);
    const [c, call] = [await connected(t, d), await open(t, d)];
    const ran = join(d.dir, "ran");
    const unknown = await call("run_with_permit", { permit_token: "prm_bogus", command: `echo x > '${ran}'` });
    assert.match(unknown.error, /command was not started; acquire again/);

    const permit = await acquire(c, "busy");
    const job = await call("run_with_permit", { permit_token: permit, command: "sleep 30" });
    const second = await call("run_with_permit", { permit_token: permit, command: `echo x > '${ran}'` });
    assert.match(second.error, /permit already in use \(permit is running_tracked/);
    assert.doesNotMatch(second.error, /acquire again/);
    assert.equal((await holders(c))[0]?.pid, job.pid, "the running job keeps its permit");
    await delay(200);
    assert.equal(existsSync(ran), false);
    await call("job_stop", { job_id: job.job_id });
    // The plugin's client is shared by the tests: a release sent after this one would reach for a daemon during the next.
    await until("the job has given its permit back", async () => (await holders(c)).length === 0);
  });

  test(`${name}: background processes hold the permit after the command exits, and job_stop ends them`, posix, async (t) => {
    const d = await startDaemon(t);
    const [c, call] = [await connected(t, d), await open(t, d)];
    const bg = backgrounding(t);
    const res = await call("run_with_permit", { permit_token: await acquire(c, "bg"), command: bg.command, wait: true });
    assert.equal(res.state, "finished");
    assert.equal(res.exit_code, 0);
    assert.equal(res.permit_released, false);
    const [holder] = await holders(c);
    assert.ok(res.next_action.includes(`wait_for_completion(request_id: "${holder.requestId}")`), res.next_action);
    await delay(600);
    assert.equal((await holders(c)).length, 1, "held across sweeps");

    assert.equal((await call("job_stop", { job_id: res.job_id })).stopping, true);
    const end = await call("wait_for_completion", { request_id: holder.requestId, timeout_ms: 10_000 });
    assert.equal(end.permit_released, true);
    assert.equal(isRunning(bg.pid()), false);
    assert.equal((await call("job_stop", { job_id: res.job_id })).stopping, false);
    const again = await call("wait_for_completion", { job_id: res.job_id });
    assert.equal(again.permit_released, true);
    assert.doesNotMatch(again.next_action, /background/);
    const status = await call("job_status", { job_id: res.job_id });
    assert.deepEqual([status.permit_released, status.note], [true, undefined]);
  });

  test(`${name}: job_stop right after the shell exits ends its background processes`, posix, async (t) => {
    const d = await startDaemon(t);
    const [c, call] = [await connected(t, d), await open(t, d)];
    const bg = backgrounding(t);
    const job = await call("run_with_permit", { permit_token: await acquire(c, "early"), command: bg.command });
    await until("the shell exits", async () => !(await call("job_status", { job_id: job.job_id })).running, 5_000, 10);
    assert.equal((await call("job_stop", { job_id: job.job_id })).stopping, true);
    await until("the background process ends", () => !isRunning(bg.pid()));
  });

  test(`${name}: a job killed by a signal reports 128 + its number, and unknown jobs what to do`, posix, async (t) => {
    const d = await startDaemon(t);
    const [c, call] = [await connected(t, d), await open(t, d)];
    const res = await call("run_with_permit", { permit_token: await acquire(c, "sig"), command: "kill -TERM $$", wait: true });
    assert.deepEqual([res.exit_code, res.signal, res.permit_released], [143, "SIGTERM", true]);
    const status = await call("job_status", { job_id: res.job_id });
    assert.deepEqual([status.running, status.exit_code, status.signal], [false, 143, "SIGTERM"]);
    for (const tool of ["job_status", "job_stop"]) {
      assert.match((await call(tool, { job_id: "job_x" })).error, /unknown job_id "job_x".*wait_for_completion\(request_id\)/);
    }
  });
}

test("run: a command that cannot start exits 127 with the permit released", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const missing = join(d.dir, "missing");
  const cwd = await runCli(d, ["run", "--cwd", missing, "--", "true"]);
  assert.equal(cwd.code, 127, cwd.stderr);
  assert.ok(cwd.stderr.includes(missing), cwd.stderr);
  const binary = await runCli(d, ["run", "--", missing, "arg"]);
  assert.equal(binary.code, 127, binary.stderr);
  assert.match(binary.stderr, /cannot start command: .*ENOENT/);
  assert.deepEqual(await holders(c), []);
});

test("run: a signal received before the permit is associated reaches the command", posix, async (t) => {
  const d = await startDaemon(t);
  const slow = join(d.dir, "slow.sock");
  const proxy = createServer((from) => {
    const to = connect(d.sock);
    to.pipe(from);
    from.on("data", (data) => void delay(String(data).includes("start_job") ? 1_500 : 0).then(() => to.write(data)));
    from.on("close", () => to.destroy());
    for (const s of [from, to]) s.on("error", () => {});
  });
  onCleanup(t, () => proxy.close());
  await once(proxy.listen(slow), "listening");

  const file = join(d.dir, "pid");
  const run = trackChild(
    spawn(process.execPath, [cliMainPath, "run", "--", `echo $$ > '${file}'; exec sleep 60`], { env: { ...d.env, LOAD_LOCK_SOCKET: slow }, stdio: "ignore" }),
    t,
  );
  await until("the command runs", () => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"), 10_000, 20);
  const pid = Number(readFileSync(file, "utf8"));
  run.kill("SIGTERM");
  const [code] = await once(run, "exit");
  assert.equal(code, 143);
  assert.equal(isRunning(pid), false);
  assert.deepEqual(await holders(await connected(t, d)), []);
});

test("run-job: a working directory that cannot be entered releases the permit", { skip: !process.getuid?.() && "root enters every directory" }, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const locked = join(d.dir, "locked");
  mkdirSync(join(locked, "project"), { recursive: true });
  onCleanup(t, () => chmodSync(locked, 0o700));
  chmodSync(locked, 0o000);
  for (const cwd of [join(locked, "project"), locked]) {
    await assert.rejects(startJobUnderPermit(c, await acquire(c, cwd), "true", { cwd }), (e: Error) => {
      assert.ok(e instanceof JobStartError && e.message.includes(`"${cwd}" does not exist or cannot be entered`), e.message);
      return true;
    });
    assert.deepEqual(await holders(c), []);
  }
});

test("run: a refused permit exits 69 without starting the command", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const ran = join(d.dir, "ran");
  const unknown = await runCli(d, ["run", "--permit", "prm_bogus", "--", `echo x > '${ran}'`]);
  assert.equal(unknown.code, 69);
  assert.match(unknown.stderr, /permit no longer startable .*acquire again/);
  const permit = await acquire(c, "started");
  await c.request("mark_started", { permitToken: permit });
  const busy = await runCli(d, ["run", "--permit", permit, "--", `echo x > '${ran}'`]);
  assert.equal(busy.code, 69);
  assert.match(busy.stderr, /permit already in use \(permit is running_untracked/);
  assert.doesNotMatch(busy.stderr, /acquire again/);
  assert.equal(existsSync(ran), false);
  assert.equal((await holders(c)).length, 1);
});

test("acquire: exits 69 for an operation whose work already runs, and 0 for a permit not started yet (#73)", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const again = async () => {
    const r = await runCli(d, ["acquire", "--agent", "me", "--op-key", "K", "--reason", "test"]);
    const { state, entry } = JSON.parse(r.stdout);
    return { code: r.code, stderr: r.stderr, state, entry };
  };
  const first = await again();
  const claimed = await again();
  assert.deepEqual([claimed.code, claimed.stderr, claimed.state, claimed.entry.phase], [0, "", "granted", "claimed"]);
  assert.equal(claimed.entry.permitToken, first.entry.permitToken);

  const { permitToken } = first.entry;
  await c.request("mark_started", { permitToken });
  const untracked = await again();
  assert.deepEqual([untracked.code, untracked.state, untracked.entry.phase], [69, "granted", "running_untracked"]);
  assert.equal(untracked.entry.permitToken, permitToken);
  assert.match(untracked.stderr, /already runs .*do not start it again; release it once its work is done: load-lock pending/);

  await c.request("release", { permitToken });
  const { requestId, permitToken: next } = (await again()).entry;
  await c.request("attach_pid", { permitToken: next, pid: spawnSleep(60, t).pid });
  const tracked = await again();
  assert.deepEqual([tracked.code, tracked.state, tracked.entry.phase], [69, "granted", "running_tracked"]);
  assert.match(tracked.stderr, new RegExp(`do not start it again; sleep until it finishes: load-lock wait --job ${requestId}`));
  for (const { stderr } of [untracked, tracked]) assert.doesNotMatch(stderr, /load-lock: permit /, "the Hermes plugin reads that as a refusal of the job's own run");
});

test("wait --id: exits 69 for a request whose work already runs, and 0 for a permit not started yet (#106)", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const granted = async () => (await c.request("acquire", { agentId: "me", opKey: "K", reason: "test" })).entry;
  const wait = async (requestId: string) => {
    const r = await runCli(d, ["wait", "--id", requestId, "--agent", "me", "--timeout", "0"]);
    const { state, entry, permit_token } = JSON.parse(r.stdout);
    return { code: r.code, stderr: r.stderr, state, phase: entry?.phase, permit_token };
  };
  const { requestId, permitToken } = await granted();
  assert.deepEqual(await wait(requestId), { code: 0, stderr: "", state: "granted", phase: "claimed", permit_token: permitToken });

  await c.request("mark_started", { permitToken });
  const untracked = await wait(requestId);
  assert.deepEqual([untracked.code, untracked.state, untracked.phase, untracked.permit_token], [69, "granted", "running_untracked", permitToken]);
  assert.match(untracked.stderr, /already runs .*do not start it again; release it once its work is done: load-lock pending/);

  await c.request("release", { permitToken });
  const next = await granted();
  await c.request("attach_pid", { permitToken: next.permitToken, pid: spawnSleep(60, t).pid });
  const tracked = await wait(next.requestId);
  assert.deepEqual([tracked.code, tracked.state, tracked.phase], [69, "granted", "running_tracked"]);
  assert.match(tracked.stderr, new RegExp(`already runs .*do not start it again; sleep until it finishes: load-lock wait --job ${next.requestId}`));
});

test("run: a signal's death exits 128 + its number, and background processes keep the permit", posix, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const killed = await runCli(d, ["run", "--", "kill -TERM $$"]);
  assert.equal(killed.code, 143, killed.stderr);
  assert.match(killed.stderr, /killed by SIGTERM/);

  const bg = backgrounding(t);
  const res = await runCli(d, ["run", "--", bg.command]);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stderr, /permit still held by background processes/);
  assert.equal((await holders(c)).length, 1);
  process.kill(bg.pid(), "SIGKILL");
  await until("the sweep releases the permit", async () => (await holders(c)).length === 0);
});

const linux = { skip: process.platform !== "linux" && "reads /proc" };

test("run-job: a process that lost its main thread holds the permit until its other threads end (#137)", { skip: linux.skip || (spawnSync("python3", ["-V"]).status !== 0 && "needs python3") }, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const script = "import ctypes, threading, time; threading.Thread(target=time.sleep, args=(60,)).start(); ctypes.CDLL(None).pthread_exit(None)";
  const bg = backgrounding(t, `python3 -c '${script}'`);
  const job = await startJobUnderPermit(c, await acquire(c, "threads"), `${bg.command}; until grep -q ' Z ' /proc/$!/stat; do sleep 0.02; done`);
  await job.exitPromise;
  await job.releasePromise;
  assert.equal(job.heldByBackground, true);
  await delay(600);
  assert.equal((await holders(c)).length, 1, "held across sweeps");
  process.kill(bg.pid(), "SIGKILL");
  await until("the sweep releases the permit", async () => (await holders(c)).length === 0);
});

test("run-job: exited processes that nobody reaped do not hold the permit (#137)", linux, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  // The sleep leaves the job's group, where its child stays, never reaped.
  const parent = backgrounding(t, "sh -c 'sleep 0 & echo $! >&3; exec setsid sleep 60'");
  const child = join(tempDir("ll-zombie-", t), "pid");
  const job = await startJobUnderPermit(
    c,
    await acquire(c, "zombie"),
    `exec 3>'${child}'; ${parent.command}; until grep -q '(sleep) S' /proc/$!/stat && grep -q ' Z ' /proc/$(cat '${child}')/stat; do sleep 0.02; done`,
  );
  await job.exitPromise;
  await job.releasePromise;
  const [state, , pgid] = readFileSync(`/proc/${readFileSync(child, "utf8").trim()}/stat`, "utf8").split(") ")[1].split(" ");
  assert.deepEqual([state, Number(pgid)], ["Z", job.pid]);
  assert.equal(job.permitReleased, true);
  assert.deepEqual(await holders(c), []);
});

test("run-job: a daemon without permit_info keeps the order spawn, then start_job", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const old = withoutPermitInfo(c);

  const job = await startJobUnderPermit(old, await acquire(c, "old"), "exit 3");
  assert.equal(await job.exitPromise, 3);
  await job.releasePromise;
  assert.deepEqual(await holders(c), []);

  const permit = await acquire(c, "old-busy");
  const running = await startJobUnderPermit(old, permit, "sleep 30");
  onCleanup(t, () => stopJob(running));
  await assert.rejects(startJobUnderPermit(old, permit, "sleep 30"), (e: Error) => {
    assert.ok(e instanceof JobStartError);
    assert.match(e.message, /permit already in use .* had started and was killed/);
    return true;
  });
  await assert.rejects(startJobUnderPermit(old, permit, "true", { cwd: join(d.dir, "missing") }), /cannot start command/);
  await delay(300);
  assert.equal((await holders(c))[0]?.pid, running.pid, "a refused job does not release the permit of the running one");
});

test("run-job: a permit lost between the check and start_job kills the command", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const permit = await acquire(c, "lost");
  let pid = 0;
  const racing = Object.create(c) as LLClient;
  racing.request = (async (method: string, params: Record<string, unknown>) => {
    if (method === "start_job") {
      pid = params.pid as number;
      await c.request("release", { permitToken: permit });
    }
    return c.request(method, params);
  }) as LLClient["request"];
  await assert.rejects(startJobUnderPermit(racing, permit, "sleep 30"), /no longer startable .* was killed.*acquire again/);
  await until("the command is killed", () => !isRunning(pid));
});

test("run-job: a failed release is kept on the job", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const failing = Object.create(c) as LLClient;
  failing.request = ((method: string, params: Record<string, unknown>) =>
    method === "release" ? Promise.reject(new ProtocolError("unavailable", "daemon gone")) : c.request(method, params)) as LLClient["request"];
  const job = await startJobUnderPermit(failing, await acquire(c, "rel"), "true");
  await job.exitPromise;
  await job.releasePromise;
  assert.equal(job.releaseError?.message, "daemon gone");
  assert.equal(job.permitReleased, false);
});

test("run-job: stopping reaches a background process that ignores SIGTERM and outlives its shell", posix, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const job = await startJobUnderPermit(c, await acquire(c, "stubborn"), "sh -c 'trap \"\" TERM; echo ready; sleep 60; true' & wait");
  await until("the child ignores SIGTERM", () => job.output!.tail().includes("ready"), 5_000, 20);
  assert.equal(await stopJob(job), true);
  await job.exitPromise;
  await job.releasePromise;
  assert.equal(job.heldByBackground, true);
  assert.equal((await jobStatusResult(job)).permit_released, false);
  await until("SIGKILL ends it and the sweep releases the permit", async () => (await holders(c)).length === 0);
});

test("run-job: an exited job's group is signalled only while the daemon holds its permit", posix, async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const bg = backgrounding(t);
  const permit = await acquire(c, "reused");
  const job = await startJobUnderPermit(c, permit, bg.command);
  await job.exitPromise;
  await job.releasePromise;
  assert.equal(job.heldByBackground, true);

  const request = c.request;
  c.request = () => Promise.reject(new ProtocolError("unavailable", "daemon gone"));
  await assert.rejects(stopJob(job), /daemon gone/);
  c.request = request;

  await c.request("release", { permitToken: permit });
  assert.equal(await stopJob(job), false);
  assert.equal(isRunning(bg.pid()), true);
});

test("run-job: a failed start leaves the permit to a job started meanwhile under the same token", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(t, d);
  const permit = await acquire(c, "shared");
  const checked = Object.create(c) as LLClient;
  let running: PermitJob | undefined;
  checked.request = (async (method: string, params: Record<string, unknown>) => {
    const res = await c.request(method, params);
    if (method === "permit_info" && !running) {
      running = await startJobUnderPermit(c, permit, "sleep 30");
      onCleanup(t, () => stopJob(running!));
    }
    return res;
  }) as LLClient["request"];
  await assert.rejects(startJobUnderPermit(checked, permit, "true", { cwd: join(d.dir, "missing") }), /cannot start command/);
  assert.equal((await holders(c))[0]?.pid, running!.pid);
});
