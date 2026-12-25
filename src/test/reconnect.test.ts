/**
 * Reconnect + update-staleness tests (issue #39): "TUI plugin fails to
 * reconnect after daemon/plugin update without an opencode restart".
 *
 * Diagnosis outcome (see the PR description): the reported incident is the
 * harness loading plugin code ONCE at startup (opencode never hot-reloads
 * plugins) — an update swaps the on-disk copy while the session keeps
 * executing the old code in memory. The feed's reconnect machinery itself
 * works. These tests pin down the surrounding behaviors that make that
 * diagnosis visible and close the real gaps found along the way:
 *
 *  - H3 (genuine bug, FIXED): a failed INITIAL connect wedged the feed in
 *    "connecting" forever — no socket was attached, so no close event could
 *    ever trigger the reconnect loop. Regression test: start a feed with
 *    spawnDaemon:false, fail, then bring a real daemon up late.
 *  - H1 repro: SIGKILL the daemon under a live feed; the client auto-spawns
 *    a replacement (same on-disk code) and the feed goes live again with a
 *    "daemon restarted" note — proving reconnect works when the plugin code
 *    in memory matches what is on disk.
 *  - "restarted onto vX" note: when the v1.3.0 handshake reports a different
 *    daemon version across a restart, the note says which version it
 *    restarted onto (mock FeedClient so we can force exact versions).
 *  - install drift: running copy older than the PATH CLI install is
 *    detected (fixture PATH) and surfaced as a surface-appropriate hint
 *    ("restart opencode to pick up vX" for the plugin).
 *  - H2 hardening: a vanished/unreadable daemon entry must fail the spawn
 *    probe ("did not come up") instead of crashing the host process with an
 *    uncaught ENOENT (subprocess test).
 */
import { type CleanupScope, daemonEnv, type DaemonHandle, daemonMainPath, daemonsIn, delay, onCleanup, runNode, setEnv, startDaemon, tempDir, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type * as P from "../shared/protocol.js";
import { DashboardFeed, type FeedClient } from "../dashboard/feed.js";
import { LLClient } from "../shared/client.js";
import { buildDashboardView, type DashboardInputs } from "../dashboard/view.js";
import { lineText, renderFrame } from "../dashboard/frame.js";
import {
  detectInstallDrift,
  hostInstalls,
  pathInstall,
  resolveDaemonEntry,
  type InstallDrift,
} from "../shared/installs.js";
import { packageVersion } from "../shared/version.js";

test("client: concurrent callers share one connection (#27)", async (t) => {
  const sock = join(tempDir("ll-shared-connect-", t), "daemon.sock");
  const accepted: Socket[] = [];
  const server = createServer((s) => {
    accepted.push(s);
    s.on("data", (data) => s.write(JSON.stringify({ id: JSON.parse(data.toString()).id, ok: true, result: {} }) + "\n"));
  });
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  const client = new LLClient({ socket: sock, spawnDaemon: false });
  onCleanup(t, () => {
    client.close();
    for (const s of accepted) s.destroy();
    server.close();
  });
  await Promise.all([client.connect(), client.request("status")]);
  await client.request("status");
  assert.equal(accepted.length, 1);
});

// ---------------------------------------------------------------- H3 regression

test("feed: failed initial connect recovers once the daemon appears (issue #39 H3)", async (t) => {
  const dir = tempDir("ll-h3-", t);
  const sock = join(dir, "daemon.sock");
  // spawnDaemon:false so the FIRST connect fails hard (no daemon, no spawn).
  const client = new LLClient({ socket: sock, stateDir: dir, spawnDaemon: false });
  const feed = new DashboardFeed(client, {
    reconnectBaseMs: 40,
    refreshDebounceMs: 5,
    slowRefreshMs: 60_000,
    inspectEveryMs: 60_000,
    driftCheckMs: 0,
  });
  onCleanup(t, () => feed.stop());
  await assert.rejects(feed.start(), /unavailable|not running/);
  await until("feed is down", () => feed.currentState() === "down", 5_000, 5);

  // Daemon shows up LATE. Before the fix, the feed stayed wedged in
  // "connecting" forever (no socket ever attached → no close event →
  // handleDisconnect never fired → no reconnect loop).
  const d = await startDaemon(t, dir);
  try {
    await until("feed goes live after late daemon spawn", () => feed.currentState() === "live");
    const v = feed.view();
    assert.ok(v.daemon, "daemon card present once live");
    assert.ok(v.daemon!.pid > 0);
  } finally {
    await feed.stop();
    await d.stop();
  }
});

// ---------------------------------------------------------------- H1 repro

test("feed: a daemon that dies under a live feed is shown down, not started; the feed is live again once one runs (#39, #126)", async (t) => {
  const d: DaemonHandle = await startDaemon(t);
  const client = new LLClient({ socket: d.sock, stateDir: d.dir });
  const feed = new DashboardFeed(client, {
    reconnectBaseMs: 40,
    refreshDebounceMs: 5,
    slowRefreshMs: 60_000,
    inspectEveryMs: 60_000,
    driftCheckMs: 0,
    eventHistory: 100,
  });
  onCleanup(t, () => feed.stop());
  await feed.start();
  assert.equal(feed.currentState(), "live");
  const oldPid = feed.view().daemon?.pid;
  assert.ok(oldPid, "daemon pid visible before kill");

  d.child.kill("SIGKILL");
  await until("feed is down", () => feed.currentState() === "down", 5_000, 5);
  assert.match(feed.view().problem ?? "", /not running .*next load-lock tool call.*load-lock service start/);
  await delay(1_000);
  await feed.reload();
  await feed.refresh();
  assert.deepEqual(daemonsIn([d.dir]), []);

  const other = new LLClient({ socket: d.sock, stateDir: d.dir });
  onCleanup(t, () => other.close());
  await other.request("status");
  await until("feed is live again on the new daemon", () => feed.currentState() === "live");
  const v = feed.view();
  assert.ok(v.daemon, "daemon card present after respawn");
  assert.notEqual(v.daemon!.pid, oldPid, "a NEW daemon process answered");
  assert.match(v.daemonRestartNote ?? "", /daemon restarted/);
  assert.equal(v.daemon!.daemonVersion, packageVersion(), "respawned daemon runs the current code");
});

test("feed: a refused force-release still has the feed reconnect at once (#126)", async (t) => {
  const c = new MockClient("1.4.0");
  c.refuses = "nobody answers";
  const feed = new DashboardFeed(c, { driftCheckMs: 0, slowRefreshMs: 0, reconnectBaseMs: 60_000 });
  onCleanup(t, () => feed.stop());
  await assert.rejects(feed.start());
  await new Promise((r) => setImmediate(r));
  c.refuses = undefined;
  await assert.rejects(feed.forceRelease("req_gone"), /unsupported method admin_release/);
  await until("the feed is live", () => feed.currentState() === "live", 1_000, 5);
});

test("feed: a force-release starts the daemon that is down, and the feed goes live (#126)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const { entry } = await c.request("acquire", { agentId: "a", opKey: "k", reason: "test" });
  const feed = new DashboardFeed(new LLClient({ socket: d.sock, stateDir: d.dir }), { driftCheckMs: 0, reconnectBaseMs: 40 });
  onCleanup(t, () => feed.stop());
  await feed.start();
  await d.stop();
  await until("feed is down", () => feed.currentState() === "down", 5_000, 5);

  await feed.forceRelease(entry.requestId);
  await until("feed is live", () => feed.currentState() === "live");
  assert.deepEqual(feed.view().pools[0].holders, []);
});

// ------------------------------------------------- restart-note version change

/** Switchable mock daemon for resync-level tests (no real processes). */
class MockClient implements FeedClient {
  daemon: { pid: number; startedAt: number; protocolVersion: number; daemonVersion?: string };
  events: P.MachineEvent[];
  latestEventId: number;
  /** Daemons older than the epoch give none. */
  withEpoch = false;
  /** Makes connect() fail. */
  refuses: string | undefined;
  /** Runs once the answer to a request is made, before the client reads it. */
  answered: (method: string) => void = () => {};
  private disconnected: () => void = () => {};
  private watcher: ((ev: Record<string, unknown>) => void) | null = null;

  constructor(version: string | undefined) {
    this.daemon = { pid: 111, startedAt: 1_000, protocolVersion: 1, daemonVersion: version };
    this.events = [{ id: 1, ts: 1_000, type: "daemon_started" } as P.MachineEvent];
    this.latestEventId = 1;
  }

  async connect(): Promise<void> {
    if (this.refuses) throw new Error(this.refuses);
  }

  async request<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const answer = this.answer<T>(method, params);
    this.answered(method);
    return answer;
  }

  private answer<T>(method: string, params: Record<string, unknown>): T {
    if (method === "status") {
      return {
        daemon: this.daemon,
        config: {
          version: 1,
          pools: {},
          offerTimeoutMs: 30_000,
          maxWaitMs: 600_000,
          maxTurnWaitMs: 600_000,
          startTimeoutMs: 600_000,
          untrackedLeaseMs: 600_000,
        },
        pools: [],
        events: { latestEventId: this.latestEventId },
      } as T;
    }
    if (method === "events") {
      const epoch = this.withEpoch ? this.daemon.startedAt : undefined;
      const otherDaemon = epoch !== undefined && params.epoch !== undefined && params.epoch !== epoch;
      const since = otherDaemon ? 0 : ((params.sinceEventId as number) ?? 0);
      return {
        epoch,
        events: this.events.filter((e) => e.id > since),
        latestEventId: this.latestEventId,
      } as T;
    }
    if (method === "watch") return {} as T;
    throw new Error(`mock: unsupported method ${method}`);
  }

  async watch(_agentId: string, onEvent: (ev: Record<string, unknown>) => void): Promise<void> {
    this.watcher = onEvent;
  }

  onDisconnect(cb: () => void): () => void {
    this.disconnected = cb;
    return () => {};
  }

  close(): void {}

  disconnect(): void {
    this.disconnected();
  }

  /** Emit an event, pushed to the watcher. */
  push(): void {
    const ev = { id: ++this.latestEventId, ts: this.daemon.startedAt, type: "config_changed" } as P.MachineEvent;
    this.events.push(ev);
    this.watcher?.({ ...ev, event: true });
  }

  /** Simulate a daemon restart, optionally onto a different version. */
  restart(newVersion: string | undefined): void {
    this.daemon = { pid: 222, startedAt: 2_000, protocolVersion: 1, daemonVersion: newVersion };
    this.events = [{ id: 1, ts: 2_000, type: "daemon_recovered" } as P.MachineEvent];
    this.latestEventId = 1;
  }
}

function mockFeed(c: MockClient): DashboardFeed {
  return new DashboardFeed(c, {
    slowRefreshMs: 0,
    driftCheckMs: 0,
    refreshDebounceMs: 60_000,
    inspectEveryMs: 60_000,
    reconnectBaseMs: 1,
  });
}

test("resync: daemon restart onto a DIFFERENT version says 'restarted onto vX (was vY)'", async () => {
  const c = new MockClient("1.4.0");
  const feed = mockFeed(c);
  await feed.start();
  assert.equal(feed.currentState(), "live");
  assert.equal(feed.view().daemonRestartNote, undefined, "no note before any restart");

  c.restart("1.5.0");
  await feed.resync();
  const note = feed.view().daemonRestartNote ?? "";
  assert.match(note, /daemon restarted onto v1\.5\.0/);
  assert.match(note, /was v1\.4\.0/);
  await feed.stop();
});

test("resync: same-version daemon restart keeps the plain pid-only note", async () => {
  const c = new MockClient("1.4.0");
  const feed = mockFeed(c);
  await feed.start();
  c.restart("1.4.0");
  await feed.resync();
  const note = feed.view().daemonRestartNote ?? "";
  assert.match(note, /daemon restarted/);
  assert.doesNotMatch(note, /onto/);
  await feed.stop();
});

test("resync: pre-handshake daemon (no version) never gets an 'onto' note", async () => {
  const c = new MockClient("1.4.0");
  const feed = mockFeed(c);
  await feed.start();
  c.restart(undefined); // old daemon: daemonVersion absent
  await feed.resync();
  const note = feed.view().daemonRestartNote ?? "";
  assert.match(note, /daemon restarted/);
  assert.doesNotMatch(note, /onto/);
  await feed.stop();
});

for (const withEpoch of [true, false]) {
  const daemon = withEpoch ? "a daemon with an epoch" : "a daemon without one";

  test(`resync: a restart is noticed when the new event ids are past the cursor (${daemon})`, async () => {
    const c = new MockClient("1.4.0");
    c.withEpoch = withEpoch;
    const feed = mockFeed(c);
    await feed.start();
    c.restart("1.4.0");
    c.push();
    c.push();
    await feed.resync();
    const v = feed.view();
    assert.match(v.daemonRestartNote ?? "", /daemon restarted/);
    assert.deepEqual(v.events.map((e) => e.id).sort(), [1, 2, 3]);
    await feed.stop();
  });

  test(`feed: an event pushed before the first pull hides no history and is no restart (${daemon})`, async () => {
    const c = new MockClient("1.4.0");
    c.withEpoch = withEpoch;
    const watch = c.watch.bind(c);
    c.watch = async (agentId, onEvent) => {
      await watch(agentId, onEvent);
      c.push();
    };
    const feed = mockFeed(c);
    await feed.start();
    const v = feed.view();
    assert.deepEqual(v.events.map((e) => e.id).sort(), [1, 2]);
    assert.equal(v.latestEventId, 2);
    assert.equal(v.daemonRestartNote, undefined);
    await feed.stop();
  });

  for (const restart of [true, false]) {
    test(`resync: an event pushed as the history is read is kept (${daemon}, restart: ${restart})`, async () => {
      const c = new MockClient("1.4.0");
      c.withEpoch = withEpoch;
      const feed = mockFeed(c);
      await feed.start();
      if (restart) c.restart("1.4.0");
      c.push();
      let pulls = 0;
      const lastPull = restart && !withEpoch ? 2 : 1;
      c.answered = (method) => {
        if (method === "events" && ++pulls === lastPull) c.push();
      };
      await feed.resync();
      c.push();
      const v = feed.view();
      assert.deepEqual(v.events.map((e) => e.id).sort(), [1, 2, 3, 4]);
      assert.equal(v.latestEventId, 4);
      assert.equal(v.daemonRestartNote !== undefined, restart);
      await feed.stop();
    });
  }

  test(`feed: a first sync that fails leaves nothing of a daemon that died (${daemon})`, async () => {
    const c = new MockClient("1.4.0");
    c.withEpoch = withEpoch;
    c.answered = (method) => {
      if (method !== "events") return;
      c.push();
      c.answered = () => {};
      c.restart("1.4.0");
      c.push();
      throw new Error("connection lost");
    };
    const feed = mockFeed(c);
    await assert.rejects(feed.start(), /connection lost/);
    await until("the feed is live", () => feed.currentState() === "live", 5_000, 5);
    assert.deepEqual(feed.view().events.map((e) => [e.id, e.ts]).sort(), [[1, 2_000], [2, 2_000]]);
    await feed.stop();
  });

  test(`resync: a restart is still noticed after a history pull that failed (${daemon})`, async () => {
    const c = new MockClient("1.4.0");
    c.withEpoch = withEpoch;
    const feed = mockFeed(c);
    await feed.start();
    c.restart("1.4.0");
    c.push();
    let pulls = 0;
    c.answered = (method) => {
      if (method === "events" && ++pulls === (withEpoch ? 1 : 2)) throw new Error("timeout");
    };
    await assert.rejects(feed.resync(), /timeout/);
    await feed.resync();
    const v = feed.view();
    assert.match(v.daemonRestartNote ?? "", /daemon restarted/);
    assert.deepEqual(v.events.map((e) => [e.id, e.ts]).sort(), [[1, 2_000], [2, 2_000]]);
    await feed.stop();
  });
}

test("resync: events pushed during a pull that fails are kept", async () => {
  const c = new MockClient("1.4.0");
  const feed = mockFeed(c);
  await feed.start();
  c.answered = (method) => {
    if (method !== "events") return;
    c.push();
    c.answered = () => {};
    throw new Error("timeout");
  };
  await assert.rejects(feed.resync(), /timeout/);
  c.push();
  assert.deepEqual(feed.view().events.map((e) => e.id).sort(), [1, 2, 3]);
  await feed.stop();
});

test("resync: two at once on a restarted daemon lose no event", async () => {
  const c = new MockClient("1.4.0");
  c.withEpoch = true;
  const feed = mockFeed(c);
  await feed.start();
  c.restart("1.4.0");
  let pulls = 0;
  c.answered = (method) => {
    if (method === "events" && ++pulls === 2) c.push();
  };
  await Promise.all([feed.resync(), feed.resync()]);
  c.push();
  assert.deepEqual(feed.view().events.map((e) => e.id).sort(), [1, 2, 3]);
  await feed.stop();
});

test("resync: an event pushed by a connection that dropped is not taken for the next daemon's", async () => {
  const c = new MockClient("1.4.0");
  const feed = mockFeed(c);
  await feed.start();
  c.answered = (method) => {
    if (method !== "status") return;
    c.answered = () => {};
    for (let i = 0; i < 5; i++) c.push();
    c.restart("1.4.0");
    c.disconnect();
  };
  await feed.resync();
  await until("the feed is live", () => feed.currentState() === "live", 5_000, 5);
  assert.deepEqual(feed.view().events.map((e) => [e.id, e.ts]), [[1, 2_000]]);
  await feed.stop();
});

// ---------------------------------------------------------------- install drift

/** Fixture PATH dir containing a fake `load-lock` install of `version`. */
function pathFixture(version: string | null, t: CleanupScope): string {
  // realpath'd: pathInstall resolves the bin through symlinks, and on macOS
  // the temporary dirs are under /tmp -> /private/tmp (issue #108)
  const dir = realpathSync(tempDir("ll-pathfix-", t));
  if (version === null) return dir; // empty dir: no bin, no package
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version }));
  const bin = join(dir, "load-lock");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return dir;
}

test("detectInstallDrift: PATH CLI newer than this copy ⇒ stale", (t) => {
  const dir = pathFixture("99.0.0", t);
  const drift = detectInstallDrift(process.platform, { PATH: dir });
  assert.equal(drift.pathVersion, "99.0.0");
  assert.ok(drift.stale, "99.0.0 > " + drift.ownVersion);
});

test("detectInstallDrift: same version ⇒ not stale; no PATH install ⇒ null", (t) => {
  const same = pathFixture(packageVersion(), t);
  const empty = pathFixture(null, t);
  const drift = detectInstallDrift(process.platform, { PATH: same });
  assert.equal(drift.pathVersion, packageVersion());
  assert.ok(!drift.stale);

  const none = detectInstallDrift(process.platform, { PATH: empty });
  assert.equal(none.pathVersion, null);
  assert.ok(!none.stale);
});

test("pathInstall: resolves through the fixture PATH dir", (t) => {
  const dir = pathFixture("99.0.0", t);
  const inst = pathInstall(process.platform, { PATH: dir });
  assert.ok(inst, "fixture install found");
  assert.equal(inst!.path, dir);
  assert.equal(inst!.version, "99.0.0");
});

test("pathInstall, hostInstalls: npm's Windows layout, the shim next to node_modules", (t) => {
  const prefix = realpathSync(tempDir("ll-winprefix-", t));
  const pkg = join(prefix, "node_modules", "@aron98", "load-lock");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(prefix, "load-lock.cmd"), "@echo off\r\n");
  assert.equal(pathInstall("win32", { PATH: prefix }), null, "a shim without a package");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version: "99.0.0" }));
  assert.deepEqual(pathInstall("win32", { PATH: prefix }), { path: pkg, version: "99.0.0" });
  assert.deepEqual(hostInstalls("win32", { PATH: prefix }), [{ path: pkg, version: "99.0.0" }]);
});

function viewInputs(drift: InstallDrift | null, surface?: "cli" | "opencode"): DashboardInputs {
  return {
    status: null,
    inspect: null,
    events: [],
    latestEventId: 0,
    state: "live",
    lastSyncAt: Date.now(),
    installDrift: drift,
    driftSurface: surface,
    now: 1_760_000_000_000,
  };
}

const STALE_DRIFT: InstallDrift = { ownVersion: "1.4.0", pathVersion: "99.0.0", stale: true };

test("view: drift note for the opencode surface says 'restart opencode to pick up vX'", () => {
  const v = buildDashboardView(viewInputs(STALE_DRIFT, "opencode"));
  assert.match(v.installDriftNote ?? "", /plugin updated — restart opencode to pick up v99\.0\.0/);
  assert.match(v.installDriftNote ?? "", /this session still runs v1\.4\.0/);
});

test("view: default (cli) drift note calls out the stale install", () => {
  const v = buildDashboardView(viewInputs(STALE_DRIFT));
  assert.match(v.installDriftNote ?? "", /PATH CLI v99\.0\.0 is newer than this copy v1\.4\.0/);
  assert.match(v.installDriftNote ?? "", /stale install/);
});

test("view: no drift note when not stale or unknown", () => {
  assert.equal(buildDashboardView(viewInputs({ ownVersion: "1.4.0", pathVersion: "1.4.0", stale: false })).installDriftNote, undefined);
  assert.equal(buildDashboardView(viewInputs({ ownVersion: "1.4.0", pathVersion: null, stale: false })).installDriftNote, undefined);
  assert.equal(buildDashboardView(viewInputs(null)).installDriftNote, undefined);
});

test("frame: with an older daemon, the command to run fits an 80-column terminal", () => {
  const note = (sandbox?: true) => {
    const inputs = viewInputs(null);
    inputs.status = { pools: [], config: { version: 1 }, daemon: { pid: 1, startedAt: 1, protocolVersion: 1, daemonVersion: "0.1.0", sandbox } } as any;
    return renderFrame(buildDashboardView(inputs), 80).map(lineText).find((l) => l.includes("v0.1.0 is older")) ?? "";
  };
  assert.match(note(), /note: run `load-lock service restart`: daemon v0\.1\.0 is older/);
  assert.match(note(true), /`load-lock service restart` on the host/);
});

test("frame: drift note renders as a `note:` line", () => {
  const v = buildDashboardView(viewInputs(STALE_DRIFT, "opencode"));
  const lines = renderFrame(v, 160).map(lineText).join("\n");
  assert.match(lines, /note: plugin updated — restart opencode to pick up v99\.0\.0/);
});

// ------------------------------------------------- unreachable daemon (issue #32)

/** The states the feed goes through, in order. */
function statesOf(feed: DashboardFeed): string[] {
  const states: string[] = [];
  feed.onState = (s) => states.push(s);
  return states;
}

test("feed: the third failed attempt in a row makes it down, and it still comes back", async (t) => {
  const c = new MockClient("1.4.0");
  const feed = mockFeed(c);
  onCleanup(t, () => feed.stop());
  const states = statesOf(feed);
  await feed.start();
  c.refuses = "nobody answers";
  let attempts = 0;
  const connect = c.connect.bind(c);
  c.connect = () => {
    attempts++;
    if (attempts <= 3) assert.equal(feed.currentState(), "reconnecting", `attempt ${attempts}`);
    return connect();
  };
  c.disconnect();
  await until("the feed is down", () => feed.currentState() === "down", 5_000, 1);
  assert.ok(attempts >= 3);
  assert.equal(feed.view().problem, "nobody answers");
  await until("it keeps retrying", () => attempts > 4, 5_000, 1);
  c.refuses = undefined;
  await until("the feed is live", () => feed.currentState() === "live", 5_000, 1);
  assert.equal(feed.view().problem, undefined);
  assert.equal(feed.view().staleMs, undefined);
  assert.deepEqual(states, ["live", "reconnecting", "down", "live"]);
});

test("feed: a connection lost before the first sync ends is not live", async (t) => {
  const c = new MockClient("1.4.0");
  const request = c.request.bind(c);
  c.request = async (method, params) => {
    if (method === "inspect") {
      c.request = request;
      c.disconnect();
    }
    return request(method, params);
  };
  const feed = mockFeed(c);
  onCleanup(t, () => feed.stop());
  await assert.rejects(feed.start(), /closed the connection/);
  await until("the feed is live", () => feed.currentState() === "live", 5_000, 1);
});

test("feed: stopping ends the wait before the next attempt", async (t) => {
  const c = new MockClient("1.4.0");
  c.refuses = "nobody answers";
  const feed = new DashboardFeed(c, { driftCheckMs: 0, slowRefreshMs: 0, reconnectBaseMs: 60_000 });
  onCleanup(t, () => feed.stop());
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  const turn = () => new Promise((r) => setImmediate(r));
  const before = timers();
  await assert.rejects(feed.start());
  await turn();
  assert.equal(timers(), before + 1, "the loop is waiting");
  await feed.stop();
  await turn();
  assert.equal(timers(), before);
});

test("feed: reload reconnects at once when it is not live, and pulls when it is", async (t) => {
  const c = new MockClient("1.4.0");
  c.refuses = "nobody answers";
  const feed = new DashboardFeed(c, { driftCheckMs: 0, slowRefreshMs: 0, reconnectBaseMs: 60_000 });
  onCleanup(t, () => feed.stop());
  await assert.rejects(feed.start());
  await new Promise((r) => setImmediate(r));
  c.refuses = undefined;
  await feed.reload();
  await until("the feed is live", () => feed.currentState() === "live", 1_000, 5);
  c.events.push({ id: 2, ts: 2_000, type: "config_changed" } as P.MachineEvent);
  c.latestEventId = 2;
  await feed.reload();
  assert.equal(feed.view().latestEventId, 2);
});

test("client: close() ends the wait for a daemon that does not come up", async (t) => {
  const dir = tempDir("ll-close-spawn-", t);
  const entry = join(dir, "never-listens.mjs");
  writeFileSync(entry, "");
  setEnv({ LOAD_LOCK_DAEMON_BIN: entry }, t);
  const client = new LLClient({ socket: join(dir, "daemon.sock"), stateDir: dir });
  const refused = assert.rejects(client.connect(), /the client was closed/);
  await until("it is starting one", () => existsSync(join(dir, "spawn.lock")), 5_000, 5);
  const closedAt = Date.now();
  client.close();
  await refused;
  assert.ok(Date.now() - closedAt < 2_000);
  assert.ok(!existsSync(join(dir, "spawn.lock")), "the next client can start one");
});

// ------------------------------------------------------------ resolveDaemonEntry

test("resolveDaemonEntry: own entry wins when it exists", () => {
  assert.equal(resolveDaemonEntry(daemonMainPath, process.platform, { PATH: "" }), daemonMainPath);
});

test("resolveDaemonEntry: vanished own entry falls back to the PATH install", (t) => {
  const dir = pathFixture("99.0.0", t);
  const nested = join(dir, "dist", "core");
  mkdirSync(nested, { recursive: true });
  const entry = join(nested, "daemon-main.js");
  writeFileSync(entry, "// fixture daemon entry\n");
  const own = join(dir, "does-not-exist", "daemon-main.js");
  assert.ok(!existsSync(own));
  assert.equal(resolveDaemonEntry(own, process.platform, { PATH: dir }), entry);
});

test("resolveDaemonEntry: vanished own entry with no usable PATH install → own unchanged", (t) => {
  const empty = pathFixture(null, t);
  const own = join(empty, "gone", "daemon-main.js");
  assert.equal(resolveDaemonEntry(own, process.platform, { PATH: empty }), own);
});

// --------------------------------------------------------------------- H2

test("ensureDaemon: unreadable daemon entry fails the probe, does not crash the host (issue #39 H2)", async (t) => {
  const dir = tempDir("ll-h2-", t);
  const sock = join(dir, "daemon.sock");
  // The child imports the COMPILED client and calls ensureDaemon with a
  // daemon entry that cannot spawn (ENOENT). Without the spawn error
  // listener, the 'error' event on the detached child is an uncaught
  // exception and the process dies before it can report anything.
  const script = join(dir, "child.mjs");
  writeFileSync(
    script,
    `import { ensureDaemon } from ${JSON.stringify(
      new URL("../shared/client.js", import.meta.url).href,
    )};\ntry {\n  await ensureDaemon(${JSON.stringify(dir)}, ${JSON.stringify(sock)});\n  console.log("unexpected: spawned");\n} catch (e) {\n  console.log("code=" + (e && e.code) + " msg=" + (e && e.message));\n}\n`,
  );
  const { code, stdout: out, stderr: err } = await runNode(["--no-warnings", script], {
    env: { ...daemonEnv(dir), LOAD_LOCK_DAEMON_BIN: "/nonexistent/load-lock-daemon-main.js" },
  });
  assert.equal(code, 0, `child must exit cleanly (stderr: ${err})`);
  assert.match(out, /unavailable/);
  assert.match(out, /did not come up/);
  assert.ok(out.includes(join(dir, "daemon.log")) && out.includes("/nonexistent/load-lock-daemon-main.js"), `where to look: ${out}`);
  assert.doesNotMatch(out, /doctor/);
});
