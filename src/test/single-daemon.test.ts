/**
 * One daemon per state dir: simultaneous first starts, what a crash leaves
 * behind, a daemon that lost the state dir, and a stopped one.
 */
import { type DaemonHandle, daemonEnv, daemonMainPath, daemonsIn, deadPids, delay, isRunning, plantRuntime, probe, runCli, runNode, setCopyVersion, spawnSleep, startDaemon, tempDir, terminate, trackChild, until } from "./testutil.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DaemonLock, lockPath } from "../core/daemon-lock.js";
import { Daemon, isProcessAlive, processStartTime } from "../core/daemon.js";
import type { LLClient } from "../shared/client.js";
import { packageVersion } from "../shared/version.js";

const POSIX = process.platform !== "win32";
const LINUX = process.platform === "linux";
const clientUrl = new URL("../shared/client.js", import.meta.url).href;

const logOf = (dir: string) => readFileSync(join(dir, "daemon.log"), "utf8");
const lockOf = (dir: string) => JSON.parse(readFileSync(lockPath(dir), "utf8"));

/** Runs `count` client processes at once, each auto-spawning; gives what each saw. */
async function clients(dir: string, count: number): Promise<{ pid: number; state: string; ms: number }[]> {
  const script = `
    import { LLClient } from ${JSON.stringify(clientUrl)};
    const from = Date.now();
    const c = new LLClient();
    await c.connect();
    const { pid } = await c.request("hello");
    const { state } = await c.request("acquire", { agentId: "A" + process.pid, opKey: "op", reason: "r" });
    console.log(JSON.stringify({ pid, state, ms: Date.now() - from }));
    process.exit(0);`;
  const env = daemonEnv(dir);
  const runs = await Promise.all(Array.from({ length: count }, () => runNode(["--input-type=module", "-e", script], { env })));
  return runs.map((r) => {
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout);
  });
}

function assertOneDaemon(dir: string, seen: { pid: number; state: string }[]): void {
  assert.equal(new Set(seen.map((s) => s.pid)).size, 1, `one pid: ${JSON.stringify(seen)}`);
  assert.equal(seen.filter((s) => s.state === "granted").length, 1, "one budget, of capacity 1");
  assert.deepEqual(daemonsIn([dir]), [seen[0].pid]);
  assert.equal(lockOf(dir).pid, seen[0].pid);
}

/** What a crashed daemon leaves: its socket file, and its lock. */
async function crashed(t: Parameters<typeof startDaemon>[0], dir?: string): Promise<DaemonHandle> {
  const d = await startDaemon(t, dir);
  await terminate(d.child, "SIGKILL");
  assert.ok(existsSync(lockPath(d.dir)));
  if (POSIX) assert.ok(existsSync(d.sock));
  return d;
}

const startAnother = (d: DaemonHandle, sock = d.sock) =>
  runNode([daemonMainPath, "--state-dir", d.dir, "--socket", sock], { env: d.env });

const answers = (c: LLClient) => c.request("hello").then((h) => h.pid as number);

test("clients connecting at once to an empty state dir share one daemon and one budget", { skip: !POSIX }, async (t) => {
  const dir = tempDir("ll-single-", t);
  assertOneDaemon(dir, await clients(dir, 6));
});

test("daemons started at once on what a crash left: one serves, the others exit", async (t) => {
  const { dir, sock, env } = await crashed(t);
  const starts = Array.from({ length: 6 }, () =>
    trackChild(spawn(process.execPath, [daemonMainPath, "--state-dir", dir, "--socket", sock], { stdio: "ignore", env }), t),
  );
  const left = () => starts.filter((c) => c.exitCode === null && c.signalCode === null);
  await until("the losers exit", () => left().length <= 1);
  await until("the winner listens", () => probe(sock));
  await delay(600); // two sweeps
  assert.deepEqual(left().map((c) => c.pid), [lockOf(dir).pid]);
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("daemon.lock.")), []);
});

test("a stale socket, daemon lock and spawn.lock: two clients get one daemon", { skip: !POSIX }, async (t) => {
  for (const info of [undefined, "{", JSON.stringify({ pid: 1, ts: Date.now() - 16_000 })]) {
    const { dir } = await crashed(t);
    const spawnLock = join(dir, "spawn.lock");
    mkdirSync(spawnLock);
    if (info !== undefined) writeFileSync(join(spawnLock, "info"), info);
    const old = Date.now() / 1000 - 16;
    utimesSync(spawnLock, old, old);
    const seen = await clients(dir, 2);
    assertOneDaemon(dir, seen);
    for (const { ms } of seen) assert.ok(ms < 10_000, `${ms} ms with ${info}`);
  }
});

test("a fresh spawn.lock without its info file is another client's: it is left alone", { skip: !POSIX }, async (t) => {
  const dir = tempDir("ll-single-", t);
  const spawnLock = join(dir, "spawn.lock");
  mkdirSync(spawnLock);
  const inode = statSync(spawnLock).ino;
  const waiting = clients(dir, 1);
  await delay(1_500);
  assert.equal(statSync(spawnLock).ino, inode);
  await startDaemon(t, dir);
  await waiting;
});

test("a second daemon exits without touching the socket, daemon.json or the journal", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  await answers(c);
  await c.request("acquire", { agentId: "A", opKey: "op", reason: "r" });
  // Stopped, the daemon rewrites nothing itself, and the kernel still accepts connections for it.
  if (POSIX) d.child.kill("SIGSTOP");
  const files = ["daemon.json", "journal.json", "daemon.lock", "daemon.log", ...(POSIX ? ["daemon.sock", "sandbox/daemon.sock"] : [])];
  const seen = () => files.map((name) => [name, statSync(join(d.dir, name)).ino, statSync(join(d.dir, name)).mtimeMs]);
  const before = seen();
  assert.equal((await startAnother(d)).code, 0);
  if (POSIX) assert.deepEqual(seen(), before);

  const other = join(d.dir, "other.sock");
  assert.equal((await startAnother(d, other)).code, 0);
  assert.equal(existsSync(other), false);
  assert.match(logOf(d.dir), new RegExp(`not started on ${other}: daemon pid ${d.child.pid} already serves`));
  if (POSIX) d.child.kill("SIGCONT");
  assert.equal(await answers(c), d.child.pid);
  c.close();
});

test("a daemon that takes no lock, as earlier versions, keeps its socket and state", { skip: !POSIX }, async (t) => {
  const dir = tempDir("ll-single-", t);
  const sock = join(dir, "daemon.sock");
  const server = createServer((s) => s.destroy());
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  t.after(() => server.close());
  const { code } = await runNode([daemonMainPath, "--state-dir", dir, "--socket", sock], { env: daemonEnv(dir) });
  assert.equal(code, 0);
  assert.equal(await probe(sock), true);
  assert.deepEqual(readdirSync(dir), ["daemon.sock"], "no lock is left either");
});

test("a daemon that takes no lock and answers on another socket keeps the state dir until service stop", { skip: !POSIX }, async (t) => {
  const dir = tempDir("ll-single-", t);
  const other = join(dir, "former.sock");
  // As 1.7.4: it writes daemon.json, answers hello and takes no lock.
  const former = trackChild(
    spawn(
      process.execPath,
      [
        "-e",
        `const socket = ${JSON.stringify(other)};
         require("net").createServer((s) => s.on("data", () => s.write(JSON.stringify({ id: 1, ok: true, result: { pid: process.pid } }) + "\\n"))).listen(socket, () =>
           require("fs").writeFileSync(${JSON.stringify(join(dir, "daemon.json"))}, JSON.stringify({ pid: process.pid, startedAt: 1, socket })));`,
      ],
      { stdio: "ignore" },
    ),
    t,
  );
  const info = () => (existsSync(join(dir, "daemon.json")) ? readFileSync(join(dir, "daemon.json"), "utf8") : "");
  await until("it serves", () => info().endsWith("}"), 5_000, 20);
  const before = info();
  const { LOAD_LOCK_SOCKET: sock, ...env } = daemonEnv(dir);

  assert.equal((await runNode([daemonMainPath, "--state-dir", dir, "--socket", sock], { env })).code, 0);
  assert.match(logOf(dir), new RegExp(`not started on ${sock}: daemon pid ${former.pid} already serves ${dir} on ${other}\\n$`));
  assert.equal(info(), before);
  assert.deepEqual([existsSync(sock), existsSync(lockPath(dir))], [false, false]);

  const named = await runCli({ env: { ...env, LOAD_LOCK_SOCKET: sock } }, ["service", "stop"]);
  assert.equal(named.code, 0, named.stderr);
  assert.ok(isRunning(former.pid!), "only the daemon of the socket the user names is stopped");
  writeFileSync(join(dir, "daemon.json"), before);

  writeFileSync(join(dir, "daemon.json"), JSON.stringify({ ...JSON.parse(before), pid: process.pid }));
  await runCli({ env }, ["service", "stop"]);
  assert.ok(isRunning(former.pid!), "a pid that the daemon does not confirm is not believed");
  writeFileSync(join(dir, "daemon.json"), before);

  const restart = await runCli({ env }, ["service", "restart"]);
  assert.equal(restart.code, 0, restart.stderr);
  assert.ok(restart.stdout.includes(`daemon (pid ${former.pid}) stopped`), restart.stdout);
  await until("it is gone", () => former.signalCode !== null, 5_000, 20);
  assert.equal(await probe(sock), true);
});

test("a daemon whose lock another one holds exits and leaves the state dir as it is", { skip: !POSIX }, async (t) => {
  for (const signal of [undefined, "SIGTERM"] as const) {
    const d = await startDaemon(t);
    const c = d.client();
    await answers(c);
    c.close();
    d.child.kill("SIGSTOP");
    const names = ["daemon.sock", "daemon.json", "journal.json", "daemon.lock"];
    for (const name of names) {
      rmSync(join(d.dir, name), { force: true });
      writeFileSync(join(d.dir, name), name === "daemon.lock" ? JSON.stringify({ id: "other", pid: process.pid, socket: "s" }) : "theirs");
    }
    const contents = () => names.map((name) => readFileSync(join(d.dir, name), "utf8"));
    const before = contents();
    if (signal) d.child.kill(signal);
    d.child.kill("SIGCONT");
    await until("it exits", () => d.child.exitCode !== null, 5_000, 20);
    assert.deepEqual(contents(), before);
    assert.match(logOf(d.dir), /another daemon serves this state dir: exiting\n$/);
  }
});

test("a daemon whose socket another one replaced exits and leaves that socket", { skip: !POSIX }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  await answers(c);
  c.close();
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(join(d.dir, "new.sock"), resolve));
  t.after(() => other.close());
  renameSync(join(d.dir, "new.sock"), d.sock);
  await until("it exits", () => d.child.exitCode !== null, 5_000, 20);
  assert.equal(await probe(d.sock), true);
});

test("a deleted socket file comes back, with the same daemon", { skip: !POSIX }, async (t) => {
  const d = await startDaemon(t);
  const before = d.client();
  await answers(before);
  rmSync(d.sock);
  const [seen] = await clients(d.dir, 1);
  assert.equal(seen.pid, d.child.pid);
  assert.equal(await answers(before), d.child.pid, "open connections are kept");
  assert.equal(lockOf(d.dir).pid, d.child.pid);
  await until("the sandbox socket answers", () => probe(join(d.dir, "sandbox", "daemon.sock")), 5_000, 20);
  before.close();
});

test("service start: names the daemon that serves the state dir on another socket", { skip: !POSIX }, async (t) => {
  const d = await startDaemon(t);
  const env = { ...d.env, LOAD_LOCK_SOCKET: join(d.dir, "other.sock") };
  const { code, stderr } = await runCli({ env }, ["service", "start"]);
  assert.notEqual(code, 0);
  assert.ok(stderr.includes(`daemon pid ${d.child.pid} already serves ${d.dir} on ${d.sock}`), stderr);
});

test("service stop: stops the daemon whose socket file was deleted", { skip: !POSIX }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  await answers(c);
  c.close();
  d.child.kill("SIGSTOP"); // no sweep binds the socket again meanwhile
  rmSync(d.sock);
  const { code, stdout, stderr } = await runCli(d, ["service", "stop", "--timeout", "500"]);
  assert.equal(code, 0, stderr);
  assert.ok(stdout.includes(`daemon (pid ${d.child.pid}) stopped`), stdout);
  await until("it is gone", () => d.child.signalCode !== null, 5_000, 20);
});

test("a daemon that cannot bind its deleted socket again stops, saying why, and gives the state dir up", { skip: !POSIX }, async (t) => {
  const dir = tempDir("ll-single-", t);
  const sockets = tempDir("ll-sockets-", t);
  const sock = join(sockets, "d.sock");
  const child = trackChild(spawn(process.execPath, [daemonMainPath, "--state-dir", dir, "--socket", sock], { stdio: "ignore", env: daemonEnv(dir) }), t);
  await until("it listens", () => probe(sock));
  await until("it serves", () => existsSync(join(dir, "journal.json")), 5_000, 20);
  rmSync(sockets, { recursive: true });
  await until("it exits", () => child.exitCode !== null, 5_000, 20);
  assert.match(logOf(dir), /d\.sock had disappeared and cannot be listened on again: /);
  assert.equal(existsSync(lockPath(dir)), false);
});

test("a state dir that is not writable is reported at once", { skip: (!POSIX || process.getuid?.() === 0) && "needs a user bound by permissions" }, async (t) => {
  for (const leftover of [false, true]) {
    const dir = tempDir("ll-single-", t);
    if (leftover) {
      mkdirSync(join(dir, "spawn.lock"));
      const old = Date.now() / 1000 - 16;
      utimesSync(join(dir, "spawn.lock"), old, old);
    }
    chmodSync(dir, 0o555);
    const script = `
      import { ensureDaemon } from ${JSON.stringify(clientUrl)};
      const from = Date.now();
      await ensureDaemon(process.env.LOAD_LOCK_STATE_DIR, process.env.LOAD_LOCK_SOCKET).catch((e) =>
        console.log(JSON.stringify({ code: e.code, message: e.message, ms: Date.now() - from })));`;
    try {
      const { stdout } = await runNode(["--input-type=module", "-e", script], { env: daemonEnv(dir) });
      const { code, message, ms } = JSON.parse(stdout);
      assert.equal(code, "unavailable");
      assert.ok(message.includes(`its state dir ${dir} is not usable: EACCES`), message);
      assert.ok(ms < 5_000, `${ms} ms`);
    } finally {
      chmodSync(dir, 0o755);
    }
  }
});

test("a stopped daemon writes nothing more, even with a request waiting for admission", async (t) => {
  const dir = tempDir("ll-single-", t);
  const sock = join(dir, "daemon.sock");
  const signals = ["SIGTERM", "SIGINT"] as const;
  const handlers = signals.map((s) => process.listeners(s));
  const daemon = new Daemon({ stateDir: dir, socket: sock, sweepMs: 50 });
  t.after(() => {
    daemon.stop();
    signals.forEach((s, i) => process.listeners(s).forEach((l) => handlers[i].includes(l) || process.removeListener(s, l)));
  });
  await daemon.start();
  const { LLClient } = await import("../shared/client.js");
  const c = new LLClient({ socket: sock, stateDir: dir, spawnDaemon: false });
  await c.connect();
  await c.request("acquire", { agentId: "A", opKey: "op", reason: "r" });
  const waiting = c.request("acquire", { agentId: "B", opKey: "op", reason: "r", waitMs: 400 }).catch((e) => e.code);
  await until("B is queued", () => daemon.machine.status().pools[0].queue.length === 1, 5_000, 10);

  daemon.stop();
  const journal = join(dir, "journal.json");
  assert.deepEqual(JSON.parse(readFileSync(journal, "utf8")).map((e: any) => e.agentId), ["A", "B"], "the waiting request is kept");
  rmSync(journal);
  assert.equal(await waiting, "unavailable");
  await delay(700);
  for (const name of ["journal.json", "daemon.json", "daemon.lock"]) assert.equal(existsSync(join(dir, name)), false, name);
});

test("a self-restart waits until the state dir can be written", async (t) => {
  const copy = plantRuntime(tempDir("ll-single-", t), "copy", "0.0.1");
  const d = await startDaemon(t, undefined, join(copy, "dist", "core", "daemon-main.js"));
  const c = d.client();
  await answers(c); // orders a restart, which finds no newer code
  setCopyVersion(copy, packageVersion());
  const info = join(d.dir, "daemon.json");
  rmSync(info);
  mkdirSync(info);
  assert.equal(await answers(c), d.child.pid);
  await delay(800);
  assert.equal(await answers(c), d.child.pid, "still served");
  rmSync(info, { recursive: true });
  await until("it restarts once it can", async () => (await answers(c).catch(() => d.child.pid)) !== d.child.pid, 10_000, 100);
  c.close();
});

const take = (dir: string, isAlive = isProcessAlive as (pid: number, startTime?: string) => boolean) =>
  DaemonLock.take(dir, { socket: join(dir, "daemon.sock"), startTime: processStartTime(process.pid), isAlive });

test("daemon.lock: held by a live process with its start time, stale otherwise", async (t) => {
  const [gone] = await deadPids(1);
  const child = spawnSleep(30, t);
  const cases: [string, object | string, boolean][] = [
    ["exited", { pid: gone }, false],
    ["live, still starting", { pid: child.pid }, true],
    ["live", { pid: child.pid, startTime: processStartTime(child.pid!) }, true],
    ["cut short", '{"id":"o', false],
  ];
  if (POSIX) cases.push(["pid reused", { pid: child.pid, startTime: "1" }, false]);
  for (const [name, holder, held] of cases) {
    const dir = tempDir("ll-lock-", t);
    writeFileSync(lockPath(dir), typeof holder === "string" ? holder : JSON.stringify({ id: "o", socket: join(dir, "none"), ...holder }));
    if (held) await assert.rejects(take(dir), { code: "denied" }, name);
    else {
      const lock = await take(dir);
      assert.equal(lockOf(dir).pid, process.pid, name);
      assert.equal(lock.isHeld(), true);
      lock.release();
      assert.deepEqual(readdirSync(dir), [], name);
    }
  }
});

test("daemon.lock: stale although another state dir's daemon answers on its socket", async (t) => {
  const other = await startDaemon(t);
  const [gone] = await deadPids(1);
  for (const [pid, held] of [[gone, false], [other.child.pid, true]] as const) {
    const dir = tempDir("ll-lock-", t);
    writeFileSync(lockPath(dir), JSON.stringify({ id: "o", pid, startTime: "1", socket: other.sock }));
    if (held) await assert.rejects(take(dir), { code: "denied" });
    else (await take(dir)).release();
  }
});

test("daemon.lock: without a start time, a live pid no longer proves a holder after 15 s", async (t) => {
  const dir = tempDir("ll-lock-", t);
  for (const offset of [-16, 3_600]) {
    writeFileSync(lockPath(dir), JSON.stringify({ id: "o", pid: process.pid, socket: join(dir, "none") }));
    const at = Date.now() / 1000 + offset;
    utimesSync(lockPath(dir), at, at);
    const lock = await take(dir);
    assert.notEqual(lockOf(dir).id, "o");
    lock.release();
  }
});

test("daemon.lock: a lock taken while the stale one was examined is put back", async (t) => {
  const dir = tempDir("ll-lock-", t);
  writeFileSync(lockPath(dir), JSON.stringify({ id: "stale", pid: 1, startTime: "gone", socket: join(dir, "none") }));
  const theirs = JSON.stringify({ id: "theirs", pid: process.pid, startTime: "live", socket: join(dir, "none") });
  const taken = take(dir, (_pid, startTime) => {
    if (startTime === "live") return true;
    writeFileSync(lockPath(dir), theirs);
    return false;
  });
  await assert.rejects(taken, { code: "denied" });
  assert.equal(readFileSync(lockPath(dir), "utf8"), theirs);
  assert.deepEqual(readdirSync(dir), ["daemon.lock"]);
});

/** Replaces an fs function for the code under test; gives what puts it back, done when the test ends anyway. */
function patchFs(t: TestContext, name: "renameSync" | "statSync", fn: (...args: string[]) => unknown): () => void {
  const patched = fs as unknown as Record<string, unknown>;
  const original = patched[name];
  const set = (value: unknown) => {
    patched[name] = value;
    syncBuiltinESMExports();
  };
  t.after(() => set(original));
  set(fn);
  return () => set(original);
}

test("daemon.lock: an unwritten lock is told from the stale empty one it replaced", async (t) => {
  const dir = tempDir("ll-lock-", t);
  writeFileSync(lockPath(dir), "");
  const old = Date.now() / 1000 - 5;
  utimesSync(lockPath(dir), old, old);
  const { renameSync: rename } = fs;
  let replaced: number | undefined;
  let moves = 0;
  patchFs(t, "renameSync", (from, to) => {
    if (replaced === undefined) {
      rmSync(lockPath(dir));
      writeFileSync(lockPath(dir), "");
      replaced = statSync(lockPath(dir)).ino;
    }
    rename(from, to);
    if (to === lockPath(dir)) assert.equal(statSync(lockPath(dir)).ino, replaced);
    else moves++;
  });
  const from = Date.now();
  await take(dir);
  assert.equal(moves, 2, "put back, then removed once it is stale itself");
  assert.ok(Date.now() - from >= 900);
});

test("daemon.lock: a holder whose lock is moved and put back meanwhile still holds it", async (t) => {
  const dir = tempDir("ll-lock-", t);
  const lock = await take(dir);
  const own = readFileSync(lockPath(dir), "utf8");
  writeFileSync(lockPath(dir), JSON.stringify({ id: "third", pid: process.pid, socket: "s" }));
  const { statSync: stat } = fs;
  const restore = patchFs(t, "statSync", (path) => {
    restore();
    const seen = stat(path);
    writeFileSync(lockPath(dir), own);
    return seen;
  });
  assert.equal(lock.isHeld(), true);
  lock.release();
});

test("daemon.lock: a live lock moved by mistake is put back over one created meanwhile", async (t) => {
  const dir = tempDir("ll-lock-", t);
  const none = join(dir, "none");
  writeFileSync(lockPath(dir), JSON.stringify({ id: "stale", pid: 1, startTime: "gone", socket: none }));
  const theirs = JSON.stringify({ id: "theirs", pid: process.pid, startTime: "live", socket: none });
  const third = JSON.stringify({ id: "third", pid: process.pid, startTime: "live", socket: none });

  const { renameSync: rename } = fs;
  const restore = patchFs(t, "renameSync", (from, to) => {
    restore();
    rename(from, to);
    writeFileSync(lockPath(dir), third, { flag: "wx" });
  });

  const taken = take(dir, (_pid, startTime) => {
    if (startTime === "live") return true;
    writeFileSync(lockPath(dir), theirs);
    return false;
  });
  await assert.rejects(taken, { code: "denied" });
  assert.equal(readFileSync(lockPath(dir), "utf8"), theirs);
  assert.deepEqual(readdirSync(dir), ["daemon.lock"]);
});

test("daemon.lock: a holder that lost it neither writes over nor removes the other's", async (t) => {
  const dir = tempDir("ll-lock-", t);
  const lock = await take(dir);
  rmSync(lockPath(dir));
  assert.equal(lock.isHeld(), true, "a lock that disappeared is created again");
  writeFileSync(lockPath(dir), JSON.stringify({ id: "o", pid: 1, socket: "s" }));
  assert.equal(lock.isHeld(), false);
  lock.release();
  assert.equal(lockOf(dir).id, "o");
});

test("isProcessAlive: a process whose main thread exited lives as long as its other threads", { skip: !LINUX || spawnSync("python3", ["-V"]).status !== 0 }, async (t) => {
  const script = "import ctypes, threading, time; threading.Thread(target=time.sleep, args=(30,)).start(); ctypes.CDLL(None).pthread_exit(None)";
  const { pid } = trackChild(spawn("python3", ["-c", script], { stdio: "ignore" }), t);
  await until("its main thread exited", () => / Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")), 5_000, 20);
  assert.equal(isProcessAlive(pid!), true);
  assert.equal(isRunning(pid!), true, "the test cleanups see it too");
});

test("isProcessAlive: a process that exited and was never reaped is not alive", { skip: !LINUX }, async (t) => {
  const parent = trackChild(spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] }), t);
  const pid = Number(String(await new Promise((resolve) => parent.stdout!.once("data", resolve))));
  await until("it is a zombie", () => !isRunning(pid), 5_000, 20);
  assert.ok(existsSync(`/proc/${pid}`));
  assert.equal(isProcessAlive(pid), false);
  assert.equal(isProcessAlive(pid, processStartTime(pid)), false);
});
