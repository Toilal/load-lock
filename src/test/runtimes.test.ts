/**
 * Runtime-copy bookkeeping (issue #52):
 *  - daemon.json records the daemon's package root + version
 *  - the client envelope carries clientRoot; the daemon keeps a known-copies
 *    list (runtimes.json) deduped by real path, ignoring bogus hints and
 *    dropping copies whose path is gone
 *  - `doctor` lists the copies
 *  - self-restart only onto the daemon's own copy or the PATH install, when
 *    one is at least the announced version; clientRoot is never executed
 *
 * Real daemons over real sockets in temp state dirs (never the user's).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, mkdirSync, writeFileSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { connect, createServer } from "node:net";
import { LLClient } from "../shared/client.js";
import { packageVersion, packageRoot } from "../shared/version.js";
import { loadRuntimes, saveRuntimes } from "../shared/runtimes.js";
import { Daemon, restartTarget } from "../core/daemon.js";
import { startDaemon, plantRuntime, setCopyVersion, cliMainPath, runCli, probe, delay, until } from "./testutil.js";

const TMP_BASE = process.env.LL_TEST_TMP ?? join(tmpdir(), "opencode");
mkdirSync(TMP_BASE, { recursive: true });

/** Send one raw envelope line; resolve the first response (or null). */
function rawRequest(sockPath: string, envelope: Record<string, unknown>, timeoutMs = 3000): Promise<any | null> {
  return new Promise((resolve) => {
    let buf = "";
    const s = connect(sockPath, () => s.write(JSON.stringify(envelope) + "\n"));
    const done = (v: any) => {
      s.destroy();
      resolve(v);
    };
    s.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx !== -1) done(JSON.parse(buf.slice(0, idx)));
    });
    s.on("error", () => done(null));
    setTimeout(() => done(null), timeoutMs).unref?.();
  });
}

/** Plant a fake package root with the given package.json name/version. */
function plantCopy(base: string, name: string, pkgName: string, version: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkgName, version }));
  return dir;
}

test("daemon.json records the daemon's package root and version", async () => {
  const d = await startDaemon();
  try {
    const info = JSON.parse(readFileSync(join(d.dir, "daemon.json"), "utf8"));
    assert.equal(info.pid, d.child.pid);
    assert.equal(info.version, packageVersion());
    assert.equal(info.packageRoot, realpathSync(packageRoot()));
    // The daemon's own copy is the first known runtime.
    assert.ok(loadRuntimes(d.dir).some((c) => c.path === info.packageRoot && c.version === packageVersion()));
  } finally {
    await d.stop();
  }
});

test("client envelope carries clientRoot", async () => {
  const capDir = mkdtempSync(join(TMP_BASE, "ll-capture-"));
  const capSock = join(capDir, "cap.sock");
  let captured = "";
  const server = createServer((s) => {
    s.on("data", (chunk) => {
      captured += chunk.toString("utf8");
      const idx = captured.indexOf("\n");
      if (idx !== -1) s.write(JSON.stringify({ id: JSON.parse(captured.slice(0, idx)).id, ok: true, result: {} }) + "\n");
    });
  });
  await new Promise<void>((r) => server.listen(capSock, r));
  try {
    const c = new LLClient({ socket: capSock, stateDir: capDir, spawnDaemon: false });
    await c.connect();
    await c.request("hello", {});
    c.close();
    const envelope = JSON.parse(captured.trim());
    assert.equal(envelope.clientRoot, packageRoot());
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(capDir, { recursive: true, force: true });
  }
});

test("known copies: recorded from handshakes, deduped by real path, bogus hints ignored, gone paths dropped", async () => {
  const d = await startDaemon();
  const base = mkdtempSync(join(TMP_BASE, "ll-copies-"));
  try {
    const a = plantCopy(base, "a", "@aron98/load-lock", "0.0.1");
    const b = plantCopy(base, "b", "@aron98/load-lock", "0.0.2");
    const foreign = plantCopy(base, "foreign", "some-other-pkg", "9.9.9");
    symlinkSync(a, join(base, "a-link"));
    // No clientVersion: these hints never trigger a self-restart.
    for (const root of [a, join(base, "a-link"), foreign, join(base, "missing"), b]) {
      const r = await rawRequest(d.sock, { id: 1, method: "hello", params: {}, clientRoot: root });
      assert.ok(r?.ok, `hello with clientRoot ${root}`);
    }
    let copies = loadRuntimes(d.dir);
    const paths = copies.map((c) => c.path);
    assert.equal(paths.filter((p) => p === realpathSync(a)).length, 1, "symlinked hint deduped by real path");
    assert.ok(copies.some((c) => c.path === realpathSync(b) && c.version === "0.0.2"), "version read from disk");
    assert.ok(!paths.some((p) => p.includes("foreign") || p.includes("missing")), `bogus hints ignored: ${paths}`);

    // Copy a disappears (e.g. npx cache cleaned); the next new sighting
    // prunes it, and a reader never reports it either.
    rmSync(a, { recursive: true, force: true });
    const c = plantCopy(base, "c", "@aron98/load-lock", "0.0.3");
    await rawRequest(d.sock, { id: 1, method: "hello", params: {}, clientRoot: c });
    const raw = JSON.parse(readFileSync(join(d.dir, "runtimes.json"), "utf8"));
    assert.ok(!raw.copies.some((x: any) => x.path === join(realpathSync(base), "a")), "gone copy pruned on disk");
    copies = loadRuntimes(d.dir);
    assert.ok(copies.some((x) => x.version === "0.0.3"));
  } finally {
    await d.stop();
    rmSync(base, { recursive: true, force: true });
  }
});

test("a daemon still opening its sandbox socket keeps the known copies and handles signals", { skip: process.platform === "win32" }, async () => {
  const base = mkdtempSync(join(TMP_BASE, "ll-start-"));
  const dir = join(base, "s");
  mkdirSync(dir);
  const handlers = process.listeners("SIGTERM");
  const daemons: Daemon[] = [];
  const starting = (whileOpening: (d: Daemon) => Promise<void>) => {
    const d = new Daemon({ stateDir: dir, socket: join(dir, "daemon.sock") });
    daemons.push(d);
    const open = (d as any).openSandboxSocket.bind(d);
    (d as any).openSandboxSocket = async () => {
      await whileOpening(d);
      return open();
    };
    return d.start();
  };
  try {
    const known = ["a", "b", "c"].map((n) => plantCopy(base, n, "@aron98/load-lock", "0.0.1"));
    const seen = known.slice(0, 2).map((path) => ({ path: realpathSync(path), version: "0.0.1", lastSeen: 1 }));
    saveRuntimes(dir, seen);
    await starting(async () => {
      assert.ok((await rawRequest(join(dir, "daemon.sock"), { id: 1, method: "hello", params: {}, clientRoot: known[2] }))?.ok);
      assert.ok(process.listenerCount("SIGTERM") > handlers.length, "signals handled");
    });
    const paths = loadRuntimes(dir).map((c) => c.path);
    for (const k of known) assert.ok(paths.includes(realpathSync(k)), `${k} in ${paths}`);
    daemons[0].stop();

    await starting(async (d) => d.stop());
    assert.equal(existsSync(join(dir, "daemon.json")), false, "stopped meanwhile: no daemon.json");
    assert.deepEqual(readdirSync(join(dir, "sandbox")), [], "stopped meanwhile: no sandbox socket");
  } finally {
    for (const d of daemons) d.stop();
    for (const sig of ["SIGTERM", "SIGINT"] as const) {
      for (const l of process.listeners(sig)) if (!handlers.includes(l as any)) process.removeListener(sig, l as any);
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("doctor lists the daemon's runtime and known copies", async () => {
  const d = await startDaemon();
  const base = mkdtempSync(join(TMP_BASE, "ll-copies-"));
  try {
    const a = plantCopy(base, "a", "@aron98/load-lock", "0.0.1");
    await rawRequest(d.sock, { id: 1, method: "hello", params: {}, clientRoot: a });
    const r = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [cliMainPath, "doctor", "--json"], { env: d.env });
      let stdout = "";
      child.stdout!.on("data", (b) => (stdout += b));
      child.stdin!.end();
      child.once("exit", (code) => resolve({ code, stdout }));
    });
    assert.equal(r.code, 0);
    const report = JSON.parse(r.stdout);
    assert.equal(report.daemonRuntime.path, realpathSync(packageRoot()));
    assert.equal(report.daemonRuntime.version, packageVersion());
    const listed = (report.knownRuntimes as Array<{ path: string; version: string }>).map((c) => `${c.version}@${c.path}`);
    assert.ok(listed.includes(`0.0.1@${realpathSync(a)}`), `planted copy listed: ${listed}`);
    assert.ok(listed.includes(`${packageVersion()}@${realpathSync(packageRoot())}`), `own copy listed: ${listed}`);
  } finally {
    await d.stop();
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------- self-restart target

/** Make `copy` the only load-lock on the returned PATH. */
function pathWith(base: string, copy?: string): string {
  const bin = join(base, "bin");
  mkdirSync(bin, { recursive: true });
  if (copy) symlinkSync(join(copy, "dist", "cli", "main.js"), join(bin, "load-lock"));
  return bin;
}

/** Start a daemon from a planted copy; only raw (version-less) envelopes talk to it. */
async function startCopyDaemon(copy: string, dir: string, path: string): Promise<{ sock: string; pid: number }> {
  const sock = join(dir, "daemon.sock");
  const child = spawn(process.execPath, [join(copy, "dist", "core", "daemon-main.js"), "--state-dir", dir, "--socket", sock], {
    stdio: "ignore",
    detached: true,
    env: { ...process.env, PATH: path },
  });
  child.unref();
  await until("planted daemon up", () => probe(sock), 10_000, 100);
  return { sock, pid: child.pid! };
}

function killFromJson(dir: string): void {
  try {
    process.kill(JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8")).pid, "SIGKILL");
  } catch {
    /* gone */
  }
}

async function helloRaw(sock: string, extra: Record<string, unknown> = {}): Promise<any> {
  const r = await rawRequest(sock, { id: 1, method: "hello", params: {}, ...extra }, 2000);
  return r?.ok ? r.result : null;
}

async function waitNewPid(sock: string, oldPid: number): Promise<any> {
  let hello: any = null;
  await until("daemon respawned", async () => {
    if (!(await probe(sock))) return false;
    hello = await helloRaw(sock);
    return hello !== null && hello.pid !== oldPid;
  });
  return hello;
}

test("restartTarget: the daemon's own copy, else the PATH install, at least as new as announced", () => {
  const base = mkdtempSync(join(TMP_BASE, "ll-target-"));
  try {
    const own = plantRuntime(base, "own", "0.1.0");
    const installed = plantRuntime(base, "installed", "0.3.0");
    const argv = [join(own, "dist", "core", "daemon-main.js"), "--state-dir", "/s"];
    const args = ["--state-dir", "/s", "--socket", "/s/x.sock"];
    const env = { PATH: pathWith(base, installed) };
    const viaPath = { args: [join(installed, "dist", "core", "daemon-main.js"), ...args], version: "0.3.0" };

    assert.deepEqual(restartTarget("0.2.0", args, argv, env), viaPath, "own copy too old: PATH install");
    assert.deepEqual(restartTarget("0.3.0", args, argv, env), viaPath);
    assert.equal(restartTarget("0.4.0", args, argv, env), null, "neither is new enough");
    assert.equal(restartTarget("0.2.0", args, argv, { PATH: "" }), null, "no PATH install");
    setCopyVersion(own, "0.2.0");
    assert.deepEqual(restartTarget("0.2.0", args, argv, env), { args: argv, version: "0.2.0" }, "own copy updated in place: same argv");
    rmSync(join(installed, "dist", "core", "daemon-main.js"));
    assert.equal(restartTarget("0.3.0", args, argv, env), null, "PATH install without a daemon entry");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("restartTarget: only host-wide PATH installs count, and all of them are looked at", () => {
  const base = realpathSync(mkdtempSync(join(TMP_BASE, "ll-target-")));
  try {
    const older = plantRuntime(base, "older", "0.1.0");
    const project = plantRuntime(base, "project-copy", "0.9.0");
    const global = plantRuntime(base, "global", "0.3.0");
    const bin = (dir: string, copy: string) => {
      mkdirSync(join(base, dir), { recursive: true });
      symlinkSync(join(copy, "dist", "cli", "main.js"), join(base, dir, "load-lock"));
      return join(base, dir);
    };
    const local = bin("project/node_modules/.bin", project);
    const plain = bin("project/tools", project);
    symlinkSync(local, join(base, "linked-bin"));
    const olderBin = bin("older-bin", older);
    const globalBin = bin("global-bin", global);
    const argv = [join(older, "dist", "core", "daemon-main.js")];
    const target = (...path: string[]) => restartTarget("0.2.0", [], argv, { PATH: path.join(":") })?.version ?? null;

    assert.equal(target(local), null, "a node_modules/.bin directory");
    assert.equal(target(join(base, "linked-bin")), null, "a link to one");
    assert.equal(target(relative(process.cwd(), plain)), null, "a relative entry");
    assert.equal(target(local, relative(process.cwd(), plain), globalBin), "0.3.0", "the host install after them");
    assert.equal(target(olderBin, globalBin), "0.3.0", "a new enough install after an older one");
    assert.equal(target(globalBin), "0.3.0");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a newer client's package root is not run: with no newer own copy or PATH install the daemon keeps running", async () => {
  const base = mkdtempSync(join(TMP_BASE, "ll-2c-"));
  const dir = join(base, "s");
  mkdirSync(dir);
  try {
    const oldCopy = plantRuntime(base, "old", "0.1.0");
    const newCopy = plantRuntime(base, "new", "0.2.0");
    const { sock, pid } = await startCopyDaemon(oldCopy, dir, pathWith(base));
    for (let i = 0; i < 2; i++) {
      assert.ok(await helloRaw(sock, { clientVersion: "0.2.0", clientRoot: newCopy }));
      await delay(800);
      const h = await helloRaw(sock);
      assert.equal(h?.pid, pid, "same daemon");
      assert.equal(h.daemonVersion, "0.1.0");
    }
    assert.equal(JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8")).packageRoot, oldCopy);

    // The copy it runs from is updated in place: the next contact restarts it.
    setCopyVersion(oldCopy, "0.2.0");
    await helloRaw(sock, { clientVersion: "0.2.0", clientRoot: newCopy });
    const h = await waitNewPid(sock, pid);
    assert.equal(h.daemonVersion, "0.2.0");
    assert.equal(JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8")).packageRoot, oldCopy);
  } finally {
    killFromJson(dir);
    rmSync(base, { recursive: true, force: true });
  }
});

test("self-restart moves the daemon onto a newer PATH install; state and journal survive", async () => {
  const base = mkdtempSync(join(TMP_BASE, "ll-2c-"));
  const dir = join(base, "s");
  mkdirSync(dir);
  const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
  try {
    const oldCopy = plantRuntime(base, "old", "0.1.0");
    const newCopy = plantRuntime(base, "new", "0.2.0");
    const installed = plantRuntime(base, "installed", "0.3.0");
    const { sock, pid } = await startCopyDaemon(oldCopy, dir, pathWith(base, installed));

    // A tracked permit held on the old daemon.
    const g = await rawRequest(sock, { id: 2, method: "acquire", params: { agentId: "A", opKey: "op1", reason: "two copies" } });
    const permitToken = g.result.entry.permitToken as string;
    await rawRequest(sock, { id: 3, method: "attach_pid", params: { permitToken, pid: sleeper.pid } });

    assert.ok(await helloRaw(sock, { clientVersion: "0.2.0", clientRoot: newCopy }));
    const h = await waitNewPid(sock, pid);
    assert.equal(h.daemonVersion, "0.3.0", "daemon now runs the PATH install");
    const info = JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8"));
    assert.equal(info.packageRoot, installed);

    const st = await rawRequest(sock, { id: 4, method: "status", params: {} });
    assert.equal(st.result.pools[0].holders.length, 1, "held permit survives the move");
    assert.equal(st.result.pools[0].holders[0].pid, sleeper.pid);
    const rel = await rawRequest(sock, { id: 5, method: "release", params: { permitToken } });
    assert.equal(rel.result.releasedNow, true, "same permit token still releases");

    // Stable afterwards, for the same client and for a newer one.
    await helloRaw(sock, { clientVersion: "0.2.0", clientRoot: newCopy });
    await helloRaw(sock, { clientVersion: "9.0.0", clientRoot: newCopy });
    await delay(600);
    assert.equal((await helloRaw(sock)).pid, h.pid);
  } finally {
    sleeper.kill("SIGKILL");
    killFromJson(dir);
    rmSync(base, { recursive: true, force: true });
  }
});

test("sandbox socket: with an older daemon, the CLI sends the user to the host and leaves the daemon alone", { skip: process.platform === "win32" }, async () => {
  const base = mkdtempSync(join(TMP_BASE, "ll-sb-"));
  const dir = join(base, "s");
  mkdirSync(dir);
  try {
    const own = plantRuntime(base, "own", "0.1.0");
    const { sock, pid } = await startCopyDaemon(own, dir, pathWith(base));
    const boxed = join(dir, "sandbox", "daemon.sock");
    await until("sandbox socket up", () => probe(boxed));
    const cli = (args: string[], env: Record<string, string> = {}) =>
      runCli({ env: { ...process.env, LOAD_LOCK_STATE_DIR: dir, LOAD_LOCK_SOCKET: boxed, ...env } } as any, args);

    const warnings = JSON.parse((await cli(["doctor", "--json"])).stdout).warnings.filter((w: string) => w.includes("v0.1.0") && w.startsWith("daemon"));
    assert.equal(warnings.length, 1, warnings.join("\n"));
    for (const text of [warnings[0], (await cli(["status"])).stdout, (await cli(["service", "status"])).stdout, (await cli(["service", "start"])).stdout]) {
      assert.match(text, /service restart` on the host/);
      assert.doesNotMatch(text, /PATH install/);
    }
    for (const sub of ["stop", "restart"]) {
      const r = await cli(["service", sub]);
      assert.equal(r.code, 70, r.stdout);
      assert.match(r.stderr, /nothing was signalled.* on the host/);
    }
    const refused = await cli(["service", "restart"], { LOAD_LOCK_SOCKET: sock, LOAD_LOCK_NO_SPAWN: "1" });
    assert.equal(refused.code, 70, refused.stdout);
    assert.match(refused.stderr, /client-only .*on the host/);
    assert.equal((await helloRaw(sock))?.pid, pid, "main socket still served");
    assert.equal((await helloRaw(boxed))?.pid, pid, "sandbox socket still served");
    assert.equal((await helloRaw(sock)).sandbox, undefined);
  } finally {
    killFromJson(dir);
    rmSync(base, { recursive: true, force: true });
  }
});

test("sandbox socket: an announced version and package root change neither the running daemon nor runtimes.json", async () => {
  const base = mkdtempSync(join(TMP_BASE, "ll-sb-"));
  const dir = join(base, "s");
  mkdirSync(dir);
  try {
    const own = plantRuntime(base, "own", "0.1.0");
    const other = plantRuntime(base, "other", "0.2.0");
    const { sock, pid } = await startCopyDaemon(own, dir, pathWith(base));
    const sandboxSock = join(dir, "sandbox", "daemon.sock");
    await until("sandbox socket up", () => probe(sandboxSock));
    setCopyVersion(own, "0.2.0"); // a trusted announcement would restart it
    const runtimes = readFileSync(join(dir, "runtimes.json"), "utf8");

    const announce = { clientVersion: "0.2.0", clientRoot: other };
    assert.equal((await helloRaw(sandboxSock, announce))?.pid, pid, "the sandbox socket is served by the same daemon");
    const failed = await rawRequest(sandboxSock, { id: 2, method: "no_such_method", params: {}, ...announce });
    assert.equal(failed.ok, false);
    await delay(800);
    assert.equal((await helloRaw(sock))?.pid, pid, "no restart");
    assert.equal(readFileSync(join(dir, "runtimes.json"), "utf8"), runtimes, "runtimes.json unchanged");

    // Same announcement on the main socket.
    await helloRaw(sock, announce);
    await waitNewPid(sock, pid);
    assert.ok(loadRuntimes(dir).some((c) => c.path === other), "recorded from the main socket");
  } finally {
    killFromJson(dir);
    rmSync(base, { recursive: true, force: true });
  }
});
