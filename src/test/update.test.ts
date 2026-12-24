/**
 * Integration tests for the update story (issue #34):
 *  - version handshake: hello/status carry daemonVersion; clients stamp
 *    their envelope with clientVersion
 *  - daemon self-restart: when the daemon's own copy was updated in place,
 *    a NEWER client makes it persist state, drain, and respawn with the
 *    same argv (state survives)
 *  - same/older clients never restart it; no restart loops per version
 *  - offered entries restart as queued and are re-offered with fresh tokens
 *  - `service stop` waits bounded, escalates to SIGKILL, verifies the
 *    socket is free, reports honestly, and signals only the pid the
 *    answering daemon gives
 *  - `service start` refusals name the conflicting pid
 *  - `doctor` reports installed copies (incl. npx-cache, #57) and warns on drift
 *
 * Modeled after daemon.test.ts: real daemons over real sockets in temp
 * state dirs (never the user's real dir).
 */
import {
  type CleanupScope,
  daemonEnv,
  type DaemonHandle,
  deadPids,
  delay,
  isRunning,
  plantRuntime,
  probe,
  runCli,
  setCopyVersion,
  spawnSleep,
  startDaemon,
  tempDir,
  terminate,
  trackChild,
  until,
} from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { connect, createServer } from "node:net";
import { LLClient } from "../shared/client.js";
import { packageVersion } from "../shared/version.js";

const ACQ = (agentId: string, opKey: string, extra: Record<string, unknown> = {}) => ({
  agentId,
  opKey,
  reason: "update-story test",
  ...extra,
});

/** Send a raw (handcrafted) envelope line; resolve the first response. */
function rawRequest(sockPath: string, envelope: Record<string, unknown>, timeoutMs = 3000): Promise<any | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const done = (v: any) => {
      if (settled) return;
      settled = true;
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
      resolve(v);
    };
    const s = connect(sockPath, () => {
      s.write(JSON.stringify(envelope) + "\n");
    });
    s.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      try {
        done(JSON.parse(buf.slice(0, idx)));
      } catch {
        done(null);
      }
    });
    s.on("error", () => done(null));
    setTimeout(() => done(null), timeoutMs).unref?.();
  });
}

/** hello envelope with an explicit client version (the handshake trigger). */
const helloFrom = (clientVersion?: string) =>
  ({ id: 1, method: "hello", params: {}, ...(clientVersion ? { clientVersion } : {}) }) as Record<string, unknown>;

/** Wait for the daemon on dir/sock to have a pid different from `oldPid`. */
async function waitRespawned(d: DaemonHandle, oldPid: number, timeoutMs = 15_000): Promise<number> {
  let pid = 0;
  await until("daemon respawned with a new pid", async () => {
    if (!(await probe(d.sock))) return false;
    const r = await rawRequest(d.sock, helloFrom(), 2000);
    if (r && r.ok && r.result && r.result.pid !== oldPid) {
      pid = r.result.pid as number;
      return true;
    }
    return false;
  }, timeoutMs);
  return pid;
}

/** A daemon running from its own planted copy, which `update()` moves to 999.0.0 in place. */
async function startUpdatableDaemon(t: CleanupScope): Promise<{ d: DaemonHandle; update: () => void }> {
  const copy = plantRuntime(tempDir("ll-own-", t), "own", packageVersion());
  const d = await startDaemon(t, undefined, join(copy, "dist", "core", "daemon-main.js"));
  return { d, update: () => setCopyVersion(copy, "999.0.0") };
}

// ------------------------------------------------------------------ tests

test("handshake: hello/status carry daemonVersion; client envelope carries clientVersion", async (t) => {
  const d = await startDaemon(t);
  try {
    const c = d.client();
    await c.connect();
    const h = (await c.request("hello", {})) as any;
    assert.equal(h.daemonVersion, packageVersion(), "hello reports the daemon package version");
    const st = (await c.request("status", {})) as any;
    assert.equal(st.daemon.daemonVersion, packageVersion(), "status reports the daemon package version");
    c.close();

    // A client with no version (pre-handshake) gets a normal response — the
    // field is additive both ways.
    const r = await rawRequest(d.sock, helloFrom());
    assert.ok(r.ok);
    assert.equal(r.result.daemonVersion, packageVersion());

    // The shared client stamps its envelope: a fake server captures the line.
    const capDir = tempDir("ll-capture-", t);
    const capSock = join(capDir, "cap.sock");
    let captured = "";
    const server = createServer((s) => {
      s.on("data", (chunk) => {
        captured += chunk.toString("utf8");
        const idx = captured.indexOf("\n");
        if (idx !== -1) {
          try {
            const msg = JSON.parse(captured.slice(0, idx));
            s.write(JSON.stringify({ id: msg.id, ok: true, result: { echo: true } }) + "\n");
          } catch {
            /* ignore */
          }
        }
      });
    });
    await new Promise<void>((r) => server.listen(capSock, r));
    const cc = new LLClient({ socket: capSock, stateDir: capDir, spawnDaemon: false });
    await cc.connect();
    await cc.request("hello", {});
    cc.close();
    await new Promise<void>((r) => server.close(() => r()));
    const envelope = JSON.parse(captured.trim());
    assert.equal(envelope.clientVersion, packageVersion(), "client envelope carries clientVersion");

    // `service status` surfaces the version too.
    const svc = await runCli(d, ["service", "status"]);
    assert.equal(svc.code, 0);
    assert.ok(svc.stdout.includes(`daemon v${packageVersion()}`), `service status shows daemon version: ${svc.stdout}`);
  } finally {
    await d.stop();
  }
});

test("self-restart: newer client respawns the daemon; held permits and queued requests survive", async (t) => {
  const { d, update } = await startUpdatableDaemon(t);
  try {
    const pid1 = d.child.pid!;
    const c = d.client();
    await c.connect();
    // A: held, tracked on a live sleeper process.
    const g = (await c.request("acquire", ACQ("A", "op1"))) as any;
    const permitToken = g.entry.permitToken as string;
    const sleeper = spawnSleep(60, t);
    await c.request("attach_pid", { permitToken, pid: sleeper.pid });
    // B: queued behind A (capacity 1).
    const q = (await c.request("acquire", ACQ("B", "op2"))) as any;
    assert.equal(q.state, "queued");
    const bRequestId = q.entry.requestId as string;
    c.close();

    // A NEWER client shows up -> the daemon answers first, then restarts.
    update();
    const r = await rawRequest(d.sock, helloFrom("999.0.0"));
    assert.ok(r.ok, "hello response still delivered before the restart");
    const pid2 = await waitRespawned(d, pid1);
    assert.notEqual(pid2, pid1);

    // Held permit survived with the same token and tracking.
    const c2 = d.client();
    await c2.connect();
    const st = (await c2.request("status", {})) as any;
    assert.equal(st.daemon.daemonVersion, "999.0.0");
    assert.equal(st.pools[0].holders.length, 1, "held permit survives the self-restart");
    assert.equal(st.pools[0].holders[0].phase, "running_tracked");
    assert.equal(st.pools[0].holders[0].pid, sleeper.pid);
    // Queued request survived, same id (idempotent re-acquire keeps working).
    assert.equal(st.pools[0].queue.length, 1, "queued request survives the self-restart");
    assert.equal(st.pools[0].queue[0].requestId, bRequestId);

    // Same permit token still releases.
    const rel = (await c2.request("release", { permitToken })) as any;
    assert.equal(rel.releasedNow, true);

    // Idempotent re-acquire of the queued request resolves to the same id.
    const again = (await c2.request("acquire", ACQ("B", "op2"))) as any;
    assert.equal(again.entry.requestId, bRequestId);
    c2.close();

  } finally {
    await d.stop();
  }
});

test("no restart for same/older clients, and no restart loop after a respawn", async (t) => {
  const { d, update } = await startUpdatableDaemon(t);
  try {
    const pid1 = d.child.pid!;
    // Same version: no restart.
    await rawRequest(d.sock, helloFrom(packageVersion()));
    await delay(600);
    const s1 = await rawRequest(d.sock, helloFrom());
    assert.equal(s1.result.pid, pid1, "same-version client does not restart the daemon");
    // Older client: no restart.
    await rawRequest(d.sock, helloFrom("0.0.1"));
    await delay(600);
    const s2 = await rawRequest(d.sock, helloFrom());
    assert.equal(s2.result.pid, pid1, "older client does not restart the daemon");
    // No clientVersion at all (pre-handshake client): no restart.
    await rawRequest(d.sock, helloFrom());
    await delay(600);
    const s3 = await rawRequest(d.sock, helloFrom());
    assert.equal(s3.result.pid, pid1);

    // Now restart for 999.0.0 ...
    update();
    await rawRequest(d.sock, helloFrom("999.0.0"));
    const pid2 = await waitRespawned(d, pid1);
    // ... and confirm neither 999.0.0 again nor an older version restarts
    // it a second time (LOAD_LOCK_RESTARTED_FOR marker prevents loops).
    await rawRequest(d.sock, helloFrom("999.0.0"));
    await delay(600);
    await rawRequest(d.sock, helloFrom("500.0.0"));
    await delay(600);
    const s4 = await rawRequest(d.sock, helloFrom());
    assert.equal(s4.result.pid, pid2, "respawned daemon is stable (no restart loop)");
  } finally {
    await d.stop();
  }
});

test("offered entry restarts as queued and is re-offered with a fresh token", async (t) => {
  const { d, update } = await startUpdatableDaemon(t);
  try {
    const pid1 = d.child.pid!;
    const cA = d.client();
    await cA.connect();
    const gA = (await cA.request("acquire", ACQ("A", "op1"))) as any;
    const cB = d.client();
    await cB.connect();
    const qB = (await cB.request("acquire", ACQ("B", "op1"))) as any;
    assert.equal(qB.state, "queued");

    // Free capacity -> B is offered (token t1).
    await cA.request("release", { permitToken: gA.entry.permitToken });
    const pend1 = (await cB.request("pending", { agentId: "B" })) as any;
    assert.equal(pend1.offers.length, 1);
    const t1 = pend1.offers[0].offerToken as string;
    assert.ok(t1);
    cA.close();
    cB.close();

    // Self-restart while the offer is outstanding.
    update();
    await rawRequest(d.sock, helloFrom("999.0.0"));
    await waitRespawned(d, pid1);

    // After the restart B is offered again — with a FRESH token.
    const c2 = d.client();
    await c2.connect();
    const pend2 = (await c2.request("pending", { agentId: "B" })) as any;
    assert.equal(pend2.offers.length, 1, "queued-then-offered request is re-offered after restart");
    const t2 = pend2.offers[0].offerToken as string;
    assert.ok(t2);
    assert.notEqual(t2, t1, "offer token is fresh after the restart");

    // The fresh token claims; the pre-restart token is stale.
    const cl = (await c2.request("claim", { offerToken: t2 })) as any;
    assert.equal(cl.entry.state, "held", "fresh offer token claims after the restart");
    await assert.rejects(c2.request("claim", { offerToken: t1 }), (e: any) => e.code === "stale_token");
    await c2.request("release", { permitToken: cl.entry.permitToken });
    c2.close();
  } finally {
    await d.stop();
  }
});

test("service stop: graceful stop verified socket-free, daemon.json cleaned", async (t) => {
  const d = await startDaemon(t);
  try {
    const r = await runCli(d, ["service", "stop"]);
    assert.equal(r.code, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.ok(r.stdout.includes("stopped"), `honest success message: ${r.stdout}`);
    assert.ok(!(await probe(d.sock)), "socket is verifiably free");
    assert.ok(!existsSync(join(d.dir, "daemon.json")), "daemon.json removed");
  } finally {
    await d.stop();
  }
});

/**
 * A fake daemon that ignores SIGTERM. `answers`: it replies to `hello` with
 * `givenPid` (default: its own pid); otherwise it accepts connections and
 * stays silent. daemon.json names `namedPid` (default: its own pid).
 */
async function startFakeDaemon(t: CleanupScope, opts: { answers: boolean; namedPid?: number; givenPid?: number }) {
  const dir = tempDir("ll-fake-", t);
  const sock = join(dir, "daemon.sock");
  const script = `
    const net = require("net");
    const [dir, sock, answers, namedPid, givenPid] = process.argv.slice(1);
    require("fs").writeFileSync(require("path").join(dir, "daemon.json"),
      JSON.stringify({ pid: Number(namedPid) || process.pid, startedAt: Date.now(), socket: sock }));
    process.on("SIGTERM", () => {});
    net.createServer((s) => {
      s.on("error", () => {});
      s.on("data", () => { if (answers === "1") s.write(JSON.stringify({ id: 1, ok: true, result: { pid: Number(givenPid) || process.pid } }) + "\\n"); });
    }).listen(sock);
  `;
  const env = daemonEnv(dir);
  const args = [dir, sock, opts.answers ? "1" : "0", String(opts.namedPid ?? 0), String(opts.givenPid ?? 0)];
  const child = trackChild(spawn(process.execPath, ["-e", script, ...args], { stdio: "ignore", env }), t);
  await until("fake daemon listens", () => probe(sock));
  return { dir, sock, env, pid: child.pid! };
}

test("service stop: escalates to SIGKILL for a daemon that ignores SIGTERM and cleans the stale socket", async (t) => {
  const f = await startFakeDaemon(t, { answers: true });
  const r = await runCli(f, ["service", "stop", "--timeout", "700"]);
  assert.equal(r.code, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  assert.ok(/SIGKILL/i.test(r.stdout), `reports the escalation honestly: ${r.stdout}`);
  await until("daemon exits", () => !isRunning(f.pid));
  assert.ok(!existsSync(f.sock), "stale socket file cleaned");
  assert.ok(!existsSync(join(f.dir, "daemon.json")), "stale daemon.json cleaned");
});

test("service stop: signals the answering daemon, not the pid daemon.json names", async (t) => {
  const bystander = spawnSleep(60, t);
  const f = await startFakeDaemon(t, { answers: true, namedPid: bystander.pid! });
  const r = await runCli(f, ["service", "stop", "--timeout", "700"]);
  assert.equal(r.code, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  assert.ok(r.stdout.includes(`pid ${f.pid}`), `names the answering daemon: ${r.stdout}`);
  await until("daemon exits", () => !isRunning(f.pid));
  await delay(200);
  assert.equal(bystander.exitCode, null);
  assert.equal(bystander.signalCode, null, "the process daemon.json names is not signalled");
});

test("service stop: a daemon whose pid does not exist here is reported and its files are kept", async (t) => {
  const [gone] = await deadPids(1);
  const f = await startFakeDaemon(t, { answers: true, givenPid: gone });
  const r = await runCli(f, ["service", "stop", "--timeout", "300"]);
  assert.equal(r.code, 70, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  assert.match(r.stderr, /does not exist here, so nothing was signalled/);
  assert.ok(await probe(f.sock), "socket kept");
  assert.ok(existsSync(join(f.dir, "daemon.json")), "daemon.json kept");
});

test("service stop: a daemon that does not answer is reported and nothing is signalled", async (t) => {
  const f = await startFakeDaemon(t, { answers: false });
  const r = await runCli(f, ["service", "stop", "--timeout", "700"]);
  assert.equal(r.code, 70, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  assert.match(r.stderr, /nothing was signalled/);
  assert.ok(r.stderr.includes(`daemon.json names pid ${f.pid}`), `points at the recorded pid: ${r.stderr}`);
  assert.ok(isRunning(f.pid), "still running");
  assert.ok(existsSync(join(f.dir, "daemon.json")), "daemon.json kept for diagnosis");
});

test("service start: refusal names the conflicting pid when the daemon hangs", async (t) => {
  const dir = tempDir("ll-refuse-", t);
  const sock = join(dir, "daemon.sock");
  // Accepts connections but never answers hello; writes daemon.json.
  const script = `
    const net = require("net");
    const fs = require("fs");
    const path = require("path");
    const dir = process.argv[1], sock = process.argv[2];
    fs.writeFileSync(path.join(dir, "daemon.json"),
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), socket: sock }));
    const srv = net.createServer((s) => { s.on("data", () => {}); });
    srv.listen(sock, () => { setInterval(() => {}, 1000); });
  `;
  const env = daemonEnv(dir);
  const child = trackChild(spawn(process.execPath, ["-e", script, dir, sock], { stdio: "ignore", env }), t);
  await until("hung listener accepts", () => probe(sock));
  const fakePid = child.pid!;
  try {
    const r = await runCli({ env }, ["service", "start", "--timeout", "1500"], undefined, 30_000);
    assert.notEqual(r.code, 0, "start must fail honestly");
    const combined = r.stdout + r.stderr;
    assert.ok(combined.includes(String(fakePid)), `refusal names the conflicting pid: ${combined}`);
    assert.ok(/daemon\.json names pid|answered from pid/.test(combined), `refusal points at the hang: ${combined}`);
  } finally {
    await terminate(child, "SIGKILL");
  }
});

test("service start: happy path reports pid + version", async (t) => {
  const d = await startDaemon(t);
  try {
    const r = await runCli(d, ["service", "start"]);
    assert.equal(r.code, 0, `stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.ok(r.stdout.includes(`running on pid ${d.child.pid}`), `names the daemon pid: ${r.stdout}`);
    assert.ok(r.stdout.includes(`daemon v${packageVersion()}`), `names the daemon version: ${r.stdout}`);
  } finally {
    await d.stop();
  }
});

test("doctor: reports installed copies, versions, daemon skew, and copy drift", async (t) => {
  const d = await startDaemon(t);
  const cacheHome = tempDir("ll-cachehome-", t);
  const fakePkg = tempDir("ll-fakepkg-", t);
  try {
    // A stale copy in opencode's npm cache (issue #34 multi-copy reality).
    // Real layout: <cache>/opencode/npm/@aron98/load-lock@latest/<ts>/...
    const cacheCopy = join(cacheHome, "opencode", "npm", "@aron98", "load-lock@latest", "1700000000000", "node_modules", "@aron98", "load-lock");
    mkdirSync(cacheCopy, { recursive: true });
    writeFileSync(
      join(cacheCopy, "package.json"),
      JSON.stringify({ name: "@aron98/load-lock", version: "0.1.2" }),
    );
    // A drift copy on PATH.
    mkdirSync(join(fakePkg, "bin"), { recursive: true });
    writeFileSync(join(fakePkg, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version: "9.9.9" }));
    writeFileSync(join(fakePkg, "bin", "load-lock"), "#!/bin/sh\ntrue\n");

    const env = {
      ...d.env,
      XDG_CACHE_HOME: cacheHome,
      PATH: join(fakePkg, "bin") + ":" + (process.env.PATH ?? ""),
    };

    const r = await runCli({ env }, ["doctor", "--json"]);
    assert.equal(r.code, 0, `stderr: ${r.stderr}`);
    const report = JSON.parse(r.stdout);
    assert.equal(report.installedVersion, packageVersion());
    // Daemon reached and versioned.
    assert.equal(report.hello.daemonVersion, packageVersion());
    // Both planted copies are detected...
    const versions = (report.copies as Array<{ source: string; path: string; version: string | null }>).map((c) => `${c.source}:${c.version}`);
    assert.ok(versions.includes("opencode-cache:0.1.2"), `opencode cache copy found: ${versions.join(", ")}`);
    assert.ok(versions.includes("path:9.9.9"), `PATH copy found: ${versions.join(", ")}`);
    assert.ok(versions.includes(`cli:${packageVersion()}`), `running copy reported: ${versions.join(", ")}`);
    // ...and the drift is warned about.
    assert.ok(Array.isArray(report.warnings) && report.warnings.length > 0);
    assert.ok(
      report.warnings.some((w: string) => w.includes("multiple load-lock versions") && w.includes("COMPATIBILITY")),
      `drift warning: ${JSON.stringify(report.warnings)}`,
    );
  } finally {
    await d.stop();
  }
});

test("doctor: lists opencode cache copies under ~/.cache on every platform, macOS included (issue #115)", async (t) => {
  const d = await startDaemon(t);
  const home = tempDir("ll-ochome-", t);
  try {
    // OpenCode caches under XDG_CACHE_HOME, else ~/.cache, on every platform
    // (never ~/Library/Caches). One copy per layout it has used:
    const oc = join(home, ".cache", "opencode");
    const planted = {
      // 2.x: npm/<name>@<spec>/<ts>/node_modules/<name>
      "2.0.1": join(oc, "npm", "@aron98", "load-lock@2.0.1", "1700000000000", "node_modules", "@aron98", "load-lock"),
      // 1.19: packages/<spec>/node_modules/<name>
      "1.19.0": join(oc, "packages", "@aron98_load-lock@1.19.0", "node_modules", "@aron98", "load-lock"),
      // 1.0: node_modules/<name>
      "1.0.0": join(oc, "node_modules", "@aron98", "load-lock"),
    };
    for (const [version, dir] of Object.entries(planted)) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version }));
    }
    // A decoy where the old code looked on macOS is not opencode's cache.
    const decoy = join(home, "Library", "Caches", "opencode", "npm", "@aron98", "load-lock@0.0.9", "1", "node_modules", "@aron98", "load-lock");
    mkdirSync(decoy, { recursive: true });
    writeFileSync(join(decoy, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version: "0.0.9" }));

    const env = { ...d.env, HOME: home, USERPROFILE: home };

    const r = await runCli({ env }, ["doctor", "--json"]);
    assert.equal(r.code, 0, `stderr: ${r.stderr}`);
    const report = JSON.parse(r.stdout);
    const copies = report.copies as Array<{ source: string; path: string; version: string | null }>;
    const cached = copies.filter((c) => c.source === "opencode-cache");
    assert.deepEqual(
      cached.map((c) => `${c.version}@${c.path}`).sort(),
      Object.entries(planted).map(([v, p]) => `${v}@${p}`).sort(),
      `exactly the planted ~/.cache copies: ${JSON.stringify(copies)}`,
    );
    assert.ok(
      report.warnings.some((w: string) => w.includes("multiple load-lock versions") && w.includes("opencode-cache=2.0.1")),
      `drift warning names the cache copy: ${JSON.stringify(report.warnings)}`,
    );
  } finally {
    await d.stop();
  }
});

test("doctor: lists a planted npx-cache copy (issue #57)", async (t) => {
  const d = await startDaemon(t);
  const home = tempDir("ll-npxhome-", t);
  try {
    // npx layout under the default npm cache: ~/.npm/_npx/<hash>/node_modules/@aron98/load-lock
    const npxCopy = join(home, ".npm", "_npx", "0123abcd4567ef89", "node_modules", "@aron98", "load-lock");
    mkdirSync(npxCopy, { recursive: true });
    writeFileSync(join(npxCopy, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version: "0.4.2" }));
    // A foreign npx entry is ignored.
    const foreign = join(home, ".npm", "_npx", "ffff", "node_modules", "@aron98", "load-lock");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "package.json"), JSON.stringify({ name: "something-else", version: "1.0.0" }));

    const env = { ...d.env, HOME: home, USERPROFILE: home };

    const r = await runCli({ env }, ["doctor", "--json"]);
    assert.equal(r.code, 0, `stderr: ${r.stderr}`);
    const report = JSON.parse(r.stdout);
    const copies = report.copies as Array<{ source: string; path: string; version: string | null }>;
    const npx = copies.filter((c) => c.source === "npx-cache");
    assert.equal(npx.length, 1, `exactly the planted npx copy: ${JSON.stringify(copies)}`);
    assert.equal(npx[0].version, "0.4.2");
    assert.equal(npx[0].path, npxCopy);
    assert.ok(
      report.warnings.some((w: string) => w.includes("multiple load-lock versions") && w.includes("npx-cache=0.4.2")),
      `drift warning names the npx copy: ${JSON.stringify(report.warnings)}`,
    );
  } finally {
    await d.stop();
  }
});
