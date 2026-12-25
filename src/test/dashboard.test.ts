/**
 * Dashboard tests (issue #10): the data plumbing behind `load-lock
 * dashboard` (alias `top`) and the OpenCode TUI plugin panel.
 *
 *  - view-model shaping (buildDashboardView) against protocol fixtures,
 *    with "now" pinned so countdowns are deterministic
 *  - formatters (fmtDuration / fmtBytes) and the utilization bar
 *  - event one-liners (eventText)
 *  - frame renderer bounds (width clamp, height slice)
 *  - DashboardFeed against a REAL daemon: live view, queue visibility,
 *    release, resync idempotence, and reconnect + event-cursor resume
 *    across a daemon SIGKILL -> fresh-daemon-on-the-same-socket restart
 *  - `load-lock top --once` smoke test (read-only, never acquires; `top`
 *    is the compat alias of the same `dashboard` command)
 */
import { cliMainPath, daemonEnv, daemonsIn, delay, homeEnv, runCli, startDaemon, tempDir, terminate, trackChild, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type * as P from "../shared/protocol.js";
import { DashboardFeed } from "../dashboard/feed.js";
import { lineText, renderFrame, utilizationBar } from "../dashboard/frame.js";
import { buildDashboardView, eventText, fmtBytes, type DashboardInputs } from "../dashboard/view.js";
import { fmtDuration } from "../shared/text.js";

const NOW = 1_760_000_000_000;

// ----------------------------------------------------------------- fixtures

function holder(): P.EntrySnapshot {
  return {
    requestId: "req_holder_000001",
    pool: "heavy",
    agentId: "agent-a",
    agentLabel: "claude-verify",
    cwd: "/w",
    opKey: "docker-build",
    reason: "docker build of harness images",
    weight: 1,
    state: "held",
    phase: "running_tracked",
    since: NOW - 30_000,
    pid: 111,
    pgid: 111,
    heldFor: 30_000,
  };
}

function statusFixture(): P.StatusResult {
  return {
    daemon: { pid: 4242, startedAt: NOW - 90_000, protocolVersion: 1 },
    config: {
      version: 3,
      pools: {},
      offerTimeoutMs: 30_000,
      maxWaitMs: 60_000,
      maxTurnWaitMs: 600_000,
      startTimeoutMs: 60_000,
      untrackedLeaseMs: 60_000,
    },
    pools: [
      {
        pool: "heavy",
        capacity: 2,
        used: 2,
        holders: [holder()],
        offers: [
          {
            requestId: "req_offer_000001",
            pool: "heavy",
            agentId: "agent-b",
            opKey: "npm-test",
            reason: "npm test",
            weight: 1,
            state: "offered",
            since: NOW - 2_000,
            offerExpiresAt: NOW + 28_000,
          },
        ],
        queue: [
          {
            requestId: "req_queue_000001",
            pool: "heavy",
            agentId: "agent-c",
            opKey: "npm-ci",
            reason: "npm ci",
            weight: 1,
            state: "queued",
            since: NOW - 5_000,
            position: 1,
          },
        ],
        paused: [
          {
            requestId: "req_paused_000001",
            pool: "heavy",
            agentId: "agent-d",
            opKey: "build",
            reason: "docker build images",
            weight: 1,
            state: "paused",
            since: NOW - 45_000,
          },
        ],
      },
    ],
    events: { latestEventId: 7 },
  };
}

function inspectFixture(): P.InspectResult {
  return {
    cpu: {
      logicalCores: 16,
      model: "Test CPU",
      loadavg: [0.4, 0.3, 0.25],
      cgroupVersion: "v2",
      cgroupCpuQuota: 250_000,
      cgroupCpuPeriod: 100_000,
      effectiveCores: 2,
      loadPerEffectiveCore: 0.2,
    },
    memory: {
      totalBytes: 34359738368,
      availableBytes: 8000000000,
      freeBytes: 7000000000,
      effectiveLimitBytes: 17179869184,
    },
    pressure: { note: "cgroup limits apply", loadPressure: "low", memPressure: "moderate" },
    loadLock: { pools: {}, suggestion: "1 parallel heavy job fits the quota" },
  };
}

function eventsFixture(): P.MachineEvent[] {
  return [
    {
      id: 5,
      ts: NOW - 1_000,
      type: "claimed",
      pool: "heavy",
      entry: holder(),
    },
    {
      id: 6,
      ts: NOW - 500,
      type: "started",
      pool: "heavy",
      entry: holder(),
      detail: "tracked pid 111",
    },
    {
      id: 7,
      ts: NOW - 100,
      type: "config_changed",
      detail: "by aron98: bump heavy capacity to 2",
    },
  ];
}

function inputs(over: Partial<DashboardInputs> = {}): DashboardInputs {
  return {
    status: statusFixture(),
    inspect: inspectFixture(),
    events: eventsFixture(),
    latestEventId: 7,
    state: "live",
    lastSyncAt: NOW - 250,
    now: NOW,
    ...over,
  };
}

// --------------------------------------------------------------- formatters

test("fmtDuration covers ms..days and negatives", () => {
  assert.equal(fmtDuration(412), "412ms");
  assert.equal(fmtDuration(3_000), "3s");
  assert.equal(fmtDuration(252_000), "4m 12s");
  assert.equal(fmtDuration(7_500_000), "2h 05m");
  assert.equal(fmtDuration((3 * 86_400 + 4 * 3_600) * 1000), "3d 4h");
  assert.equal(fmtDuration(-500), "-500ms");
});

test("fmtBytes is compact and clamps units", () => {
  assert.equal(fmtBytes(512), "512B");
  assert.equal(fmtBytes(512 * 1024), "512Ki");
  assert.equal(fmtBytes(12.4 * 1024 ** 3), "12.4Gi");
  assert.equal(fmtBytes(200 * 1024 ** 2), "200Mi");
});

test("utilizationBar clamps and fills", () => {
  assert.equal(utilizationBar(0.5, 10), "#####-----");
  assert.equal(utilizationBar(1.5, 10), "##########");
  assert.equal(utilizationBar(-1, 10), "----------");
  assert.equal(utilizationBar(0, 0).length, 3); // width floor of 3
});

// ---------------------------------------------------------------- eventText

test("eventText renders one-liners per event type", () => {
  assert.match(eventText({ id: 8, ts: 0, type: "released", entry: holder(), outcome: "failure", detail: "3 tests failed" }), / — failure — 3 tests failed$/);
  assert.equal(
    eventText({ id: 6, ts: 0, type: "started", entry: holder(), detail: "tracked pid 111" }),
    "started claude-verify: tracked pid 111",
  );
  assert.match(
    eventText({ id: 2, ts: 0, type: "offer_expired", pool: "heavy" }),
    /paused \(rejoin to requeue\)/,
  );
  assert.match(eventText({ id: 5, ts: 0, type: "cancelled", entry: holder(), detail: "paused for 60 min without rejoining" }), /^cancelled .* — paused for 60 min/);
  assert.equal(
    eventText({ id: 7, ts: 0, type: "config_changed", detail: "by aron98: bump capacity" }),
    "config changed: by aron98: bump capacity",
  );
  assert.equal(
    eventText({
      id: 1,
      ts: 0,
      type: "released",
      pool: "heavy",
      entry: {
        requestId: "r",
        pool: "heavy",
        agentId: "agent-x",
        opKey: "k",
        reason: "npm test",
        weight: 1,
        state: "released",
        since: 0,
      },
    }),
    "released heavy agent-x (npm test)",
  );
});

// ------------------------------------------------------------ view shaping

test("buildDashboardView shapes pools, cards, machine and events", () => {
  const v = buildDashboardView(inputs());
  assert.equal(v.state, "live");
  assert.equal(v.latestEventId, 7);
  assert.equal(v.daemon?.pid, 4242);
  assert.equal(v.daemon?.uptimeMs, 90_000);
  assert.equal(v.daemon?.configVersion, 3);

  const pool = v.pools[0]!;
  assert.equal(pool.pool, "heavy");
  assert.equal(pool.capacity, 2);
  assert.equal(pool.used, 2);
  assert.equal(pool.free, 0);
  assert.equal(pool.utilization, 1);
  assert.equal(pool.heldWeight, 1);
  assert.equal(pool.offeredWeight, 1);

  const h = pool.holders[0]!;
  assert.equal(h.agent, "claude-verify");
  assert.equal(h.phase, "running_tracked");
  assert.equal(h.phaseLabel, "running (tracked)");
  assert.equal(h.pid, 111);
  assert.equal(h.heldMs, 30_000);
  assert.equal(h.startDeadlineInMs, undefined); // only for claimed

  const o = pool.offers[0]!;
  assert.equal(o.agentId, "agent-b");
  assert.equal(o.claimInMs, 28_000);

  const q = pool.queue[0]!;
  assert.equal(q.position, 1);
  assert.equal(q.waitMs, 5_000);

  assert.equal(pool.paused[0]!.pausedMs, 45_000);

  assert.equal(v.machine?.effectiveCores, 2);
  assert.equal(v.machine?.cgroupCpus, 2.5);
  assert.equal(v.machine?.memPressure, "moderate");
  assert.equal(v.machine?.suggestion, "1 parallel heavy job fits the quota");

  // events are newest-first with agoMs relative to now
  assert.deepEqual(
    v.events.map((e) => e.id),
    [7, 6, 5],
  );
  assert.equal(v.events[2]!.agoMs, 1_000);
});

test("buildDashboardView tolerates missing status/inspect and carries the restart note", () => {
  const v = buildDashboardView(inputs({ status: null, inspect: null, state: "reconnecting", daemonRestartNote: "daemon restarted (pid 7); event history re-synced" }));
  assert.equal(v.daemon, null);
  assert.equal(v.machine, null);
  assert.deepEqual(v.pools, []);
  assert.equal(v.state, "reconnecting");
  assert.match(v.daemonRestartNote ?? "", /daemon restarted/);
});

// ------------------------------------------------------------ frame bounds

test("renderFrame clamps width and height", () => {
  const v = buildDashboardView(inputs());
  for (const [w, h] of [
    [60, 20],
    [100, 40],
    [10, 10], // width floors at 40
  ] as const) {
    const maxW = Math.max(40, Math.min(w, 240));
    const lines = renderFrame(v, w, h).map(lineText);
    assert.ok(lines.length <= h, `height respected for ${w}x${h}`);
    for (const line of lines) assert.ok(line.length <= maxW, `width respected for ${w}x${h}`);
  }
  const tall = renderFrame(v, 100, 1000).map(lineText);
  assert.ok(tall.some((l) => l.includes("POOL heavy")));
  assert.ok(tall.some((l) => l.includes("EVENTS (newest first)")));
  assert.ok(tall.some((l) => l.includes("HELD   claude-verify")));
  assert.ok(tall.some((l) => l.includes("OFFER  agent-b")));
  assert.ok(tall.some((l) => l.includes("QUEUE  #1")));
  assert.ok(tall.some((l) => l.includes("PAUSED agent-d")));
});

test("the frame gives the weight of a request that has one above 1 (#40)", () => {
  const status = statusFixture();
  const rows = () => renderFrame(buildDashboardView(inputs({ status })), 100).map(lineText).filter((l) => /^  (HELD|OFFER|QUEUE|PAUSED)/.test(l));
  assert.doesNotMatch(rows().join("\n"), /weight/);
  const [pool] = status.pools;
  for (const e of [...pool.holders, ...pool.offers, ...pool.queue, ...pool.paused]) Object.assign(e, { weight: 2, reason: "a long command ".repeat(10) });
  assert.equal(rows().length, 4);
  for (const row of rows()) assert.match(row, / · weight 2( —|$)/);
});

/** The frame as text, one row per line. */
const frameText = (over: Partial<DashboardInputs>, height?: number, hints?: string[]): string =>
  renderFrame(buildDashboardView(inputs(over)), 100, height, hints).map(lineText).join("\n");

test("a feed that never had a status shows the connection, not an empty configuration", () => {
  const none = { status: null, inspect: null, events: [], lastSyncAt: 0 };
  for (const [state, words] of [
    ["connecting", /connecting…/],
    ["reconnecting", /not connected, retrying/],
    ["down", /unreachable, still retrying/],
  ] as const) {
    const text = frameText({ ...none, state });
    assert.match(text, words);
    assert.doesNotMatch(text, /no pools|EVENTS|ago|never/, state);
  }
});

test("a down frame gives the whole reason, on lines that fit", () => {
  const path = `/${"long/".repeat(50)}daemon.sock`;
  const problem = `the daemon is not reachable at ${path} ${"and so on ".repeat(20)}until the end`;
  const text = frameText({ status: null, inspect: null, state: "down", problem });
  assert.match(text, /until the end/);
  assert.doesNotMatch(text, /…/);
  assert.ok(text.replace(/\n {2}/g, "").includes(path), "the path is whole");
  assert.doesNotMatch(frameText({ state: "reconnecting", problem }), /until the end/);
});

test("stale data shows its age, and its durations stop", () => {
  const lastSyncAt = NOW - 40_000;
  for (const state of ["reconnecting", "down"] as const) {
    const v = buildDashboardView(inputs({ state, lastSyncAt }));
    assert.equal(v.staleMs, 40_000);
    assert.equal(v.daemon?.uptimeMs, 50_000);
    const later = buildDashboardView(inputs({ state, lastSyncAt, now: NOW + 5_000 }));
    assert.equal(later.staleMs, 45_000);
    assert.deepEqual(later.pools, v.pools);
    assert.deepEqual(later.daemon, v.daemon);
    const frame = renderFrame(v);
    assert.match(lineText(frame[0]!), /last update 40s ago/);
    assert.match(frame.map(lineText).join("\n"), /POOL heavy/);
  }
  for (const state of ["live", "connecting"] as const) assert.equal(buildDashboardView(inputs({ state })).staleMs, undefined);
  assert.doesNotMatch(frameText({}), /last update/);
});

test("a pool above its capacity says by how much", () => {
  const status = statusFixture();
  status.pools[0]!.used = 5;
  const pool = buildDashboardView(inputs({ status })).pools[0]!;
  assert.deepEqual([pool.overBy, pool.free, pool.utilization], [3, 0, 1]);
  assert.match(frameText({ status }), /5\/2 used · over by 3/);
  assert.equal(buildDashboardView(inputs()).pools[0]!.overBy, 0);
  assert.doesNotMatch(frameText({}), /over by/);

  const role = (used: number) => {
    Object.assign(status.pools[0]!, { capacity: 0, used });
    return renderFrame(buildDashboardView(inputs({ status }))).find((l) => l[0]!.text.startsWith("POOL"))![0]!.role;
  };
  assert.deepEqual([role(2), role(0)], ["warn", "accent"]);
});

test("the frame says how many CPUs the cgroup quota allows, and nothing without one", () => {
  const machineLine = (cpu: Partial<P.CpuInfo>) => {
    const inspect = inspectFixture();
    Object.assign(inspect.cpu, cpu);
    return renderFrame(buildDashboardView(inputs({ inspect })), 200).map(lineText).find((l) => l.startsWith("MACHINE"))!;
  };
  assert.match(machineLine({}), /\(effective 2 · cgroup v2 quota 2\.5 CPU\)/);
  assert.match(machineLine({ cgroupCpuQuota: 50_000, cgroupCpuPeriod: null }), /quota 0\.5 CPU/);
  assert.match(machineLine({ cgroupCpuQuota: null }), /\(effective 2\)/);
});

test("the machine suggestion is on the frame", () => {
  assert.match(frameText({}), /suggestion: 1 parallel heavy job fits the quota/);
});

test("a frame that is cut says how many rows are, and keeps the first hint", () => {
  const hints = ["q quit", "a second hint"];
  const all = frameText({}).split("\n");
  assert.deepEqual(frameText({}, 1000, hints).split("\n"), [...all, "", ...hints]);
  assert.deepEqual(frameText({}, all.length + 1, hints).split("\n"), [...all, "q quit"]);
  assert.deepEqual(frameText({}, all.length, hints).split("\n"), [...all.slice(0, -2), "… 2 more", "q quit"]);
  assert.deepEqual(frameText({}, 3, hints).split("\n"), [all[0], `… ${all.length - 1} more`, "q quit"]);
  assert.deepEqual(frameText({}, 2, hints).split("\n"), [all[0], `… ${all.length - 1} more`]);
  assert.deepEqual(frameText({}, 1, hints).split("\n"), [all[0]]);
});

// -------------------------------------------------- feed against a real daemon

test("feed: live view, queue, release, cursor resume across a daemon restart", async (t) => {
  const d = await startDaemon(t);
  const feed = new DashboardFeed(d.client(), {
    refreshDebounceMs: 5,
    reconnectBaseMs: 40,
    slowRefreshMs: 60_000,
    inspectEveryMs: 10_000,
    eventHistory: 100,
  });
  try {
    await feed.start();
    assert.equal(feed.currentState(), "live");

    const ctl = d.client();
    const granted = (await ctl.request<P.AcquireResult>("acquire", {
      agentId: "agent-a",
      agentLabel: "holder-agent",
      opKey: "build-a",
      reason: "integration test heavy build",
    })) as Extract<P.AcquireResult, { state: "granted" }>;
    assert.equal(granted.state, "granted");
    const tokenA = granted.entry.permitToken!;

    // Associate the pid via the documented flow (acquire -> start_job).
    // Note: `AcquireParams.pid` is a deprecated shorthand the daemon does
    // not implement — start_job is the supported association path.
    await ctl.request("start_job", { permitToken: tokenA, pid: process.pid });

    await until("holder card visible (tracked)", () => feed.view().pools[0]?.holders[0]?.phase === "running_tracked");
    const card = feed.view().pools[0]!.holders[0]!;
    assert.equal(card.agent, "holder-agent");
    assert.equal(card.phase, "running_tracked");
    assert.equal(card.pid, process.pid);

    // Regression (watch_started cursor bug): the daemon's watch confirmation
    // reports the full latestEventId, but the feed must NOT adopt it as its
    // cursor — the initial sync still has to pull the whole event history.
    await until("event feed populated from history", () => feed.view().events.length > 0);
    assert.ok(
      feed.view().events.some((e) => e.text.includes("daemon started")),
      "daemon_started from history must be in the feed",
    );
    assert.ok(
      feed.view().events.some((e) => e.text.includes("holder-agent")),
      "the grant/claim events for holder-agent must be in the feed",
    );

    // second acquire queues (capacity 1 by default)
    const queued = (await ctl.request<P.AcquireResult>("acquire", {
      agentId: "agent-b",
      agentLabel: "queued-agent",
      opKey: "test-b",
      reason: "npm test suite",
      waitMs: 200,
    })) as Extract<P.AcquireResult, { state: "queued" }>;
    assert.equal(queued.state, "queued");
    await until("queue card visible", () => feed.view().pools[0]?.queue.length === 1);
    assert.equal(feed.view().pools[0]!.queue[0]!.agent, "queued-agent");

    // resync is idempotent: repeated pulls never duplicate event ids
    await feed.resync();
    await feed.resync();
    const ids = feed.view().events.map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length, "no duplicate event ids after repeated resync");

    // release frees capacity; FIFO immediately reserves it for the queued
    // head (agent-b) as an offer — the feed must surface the offer card live.
    await ctl.request("release", { permitToken: tokenA, outcome: "success" });
    await until("holder released", () => feed.view().pools[0]?.holders.length === 0);
    await until("queued head receives the offer", () => feed.view().pools[0]?.offers.length === 1);
    const offer = feed.view().pools[0]!.offers[0]!;
    assert.equal(offer.agent, "queued-agent");
    assert.ok(offer.claimInMs > 0, "claim-window countdown is live");

    // retire the queued request so capacity frees up for the next acquire
    await ctl.request("cancel", { requestId: queued.entry.requestId });
    await until(
      "offer and queue drained after cancel",
      () =>
        (feed.view().pools[0]?.offers.length ?? 0) + (feed.view().pools[0]?.queue.length ?? 0) === 0,
    );

    // hold again so the journal has a permit to restore across the restart
    const granted2 = (await ctl.request<P.AcquireResult>("acquire", {
      agentId: "agent-a",
      agentLabel: "holder-agent",
      opKey: "build-a2",
      reason: "survives daemon restart",
    })) as Extract<P.AcquireResult, { state: "granted" }>;
    const tokenA2 = granted2.entry.permitToken!;
    await ctl.request("start_job", { permitToken: tokenA2, pid: process.pid });
    await until("second holder visible (tracked)", () => feed.view().pools[0]?.holders[0]?.phase === "running_tracked");

    const oldPid = feed.view().daemon?.pid;
    await terminate(d.child, "SIGKILL"); // SIGKILL: no clean shutdown

    await until("feed notices the loss", () => feed.currentState() !== "live");

    // fresh daemon on the SAME state dir + socket (journal recovery path)
    await d.respawn();
    await until("feed is live again", () => feed.currentState() === "live");

    const v = feed.view();
    assert.notEqual(v.daemon?.pid, oldPid);
    assert.match(v.daemonRestartNote ?? "", /daemon restarted/);
    // event ids restarted from ~1 and the cursor reset with them
    assert.ok(v.latestEventId < 20, `cursor reset across restart (got #${v.latestEventId})`);
    // journal recovered the held permit and the event feed re-synced
    await until("recovered holder visible", () => feed.view().pools[0]?.holders.length === 1);
    const texts = feed.view().events.map((e) => e.text).join("\n");
    assert.match(texts, /daemon recovered/);

    // live updates still flow against the new daemon
    const ctl2 = d.client();
    await ctl2.request("release", { permitToken: tokenA2, outcome: "success" });
    await until("post-restart release reflected", () => feed.view().pools[0]?.holders.length === 0);
    ctl2.close();
    ctl.close();
  } finally {
    await feed.stop();
    await d.stop();
  }
});

// ------------------------------------------------------------- top smoke

test("load-lock top --once renders one frame and exits clean", async (t) => {
  const d = await startDaemon(t);
  try {
    const r = await runCli(d, ["top", "--once"]);
    assert.equal(r.code, 0);
    assert.ok(r.stdout.includes("load-lock dashboard"), "banner present");
    assert.ok(r.stdout.includes("POOL heavy"), "pool line present");
    assert.doesNotMatch(r.stdout, /q quit|r resync/, "no key hints");
    assert.ok(!r.stdout.includes("\x1b"), "plain text");
  } finally {
    await d.stop();
  }
});

/** Runs argv[1:] in a terminal of 24 rows and 80 columns, its keys on stdin. */
const PTY_DRIVER = `
import fcntl, os, pty, select, struct, sys, termios
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
while True:
    ready, _, _ = select.select([fd, 0], [], [])
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        keys = os.read(0, 16)
        if not keys:
            break
        os.write(fd, keys)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
const noPty = process.platform === "win32" || spawnSync("python3", ["-c", "import pty"]).status !== 0;

test("load-lock top starts no daemon: it says so, goes live once one runs, and shows it down once stopped (#126)", { skip: noPty }, async (t) => {
  const dir = tempDir("ll-top-none-", t);
  const env = { ...daemonEnv(dir), LOAD_LOCK_NO_SPAWN: "0" };
  const once = await runCli({ env }, ["top", "--once"]);
  assert.equal(once.code, 70);
  assert.match(once.stderr, /daemon is not running .*next load-lock tool call.*load-lock service start/);

  const child = trackChild(spawn("python3", ["-c", PTY_DRIVER, process.execPath, cliMainPath, "top"], { env: { ...env, TERM: "xterm" } }), t);
  let out = "";
  child.stdout!.on("data", (data) => (out += data));
  await until("it is down", () => out.includes("DAEMON DOWN"));
  assert.match(out, /load-lock service start/);
  await delay(1_500);
  assert.deepEqual(daemonsIn([dir]), []);

  assert.equal((await runCli({ env }, ["status"])).code, 0);
  await until("it is live", () => out.includes("daemon pid"));
  out = "";
  assert.equal((await runCli({ env }, ["service", "stop"])).code, 0);
  await until("it is down again", () => out.includes("DAEMON DOWN"));
  await delay(1_500);
  assert.deepEqual(daemonsIn([dir]), []);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.stdin!.write("q");
  assert.equal(await exited, 0);
});

test("the live dashboard stays open without a daemon, says so, and never clears the screen", { skip: noPty }, async (t) => {
  const dir = tempDir("ll-top-", t);
  const env = { ...homeEnv(dir), LOAD_LOCK_STATE_DIR: dir, LOAD_LOCK_NO_SPAWN: "1", TERM: "xterm" };
  const child = trackChild(spawn("python3", ["-c", PTY_DRIVER, process.execPath, cliMainPath, "dashboard"], { env }), t);
  let out = "";
  child.stdout!.on("data", (data) => (out += data));
  await until("the frame says it", () => out.includes("DAEMON DOWN") && out.includes("LOAD_LOCK_NO_SPAWN is set"));
  assert.match(out, /unreachable, still retrying/);
  assert.match(out, /q quit/);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.stdin!.write("q");
  assert.equal(await exited, 0);
  assert.ok(!out.includes("\x1b[2J"), "no full clear");
  assert.ok(out.includes("\x1b[?7h"), "wrapping is back");
});

test("the memory available on the frame is what the cgroup limit leaves, no more than the machine has", () => {
  const available = (memory: Partial<P.MemInfo>) => {
    const inspect = inspectFixture();
    Object.assign(inspect.memory, { availableBytes: 8 * 1024 ** 3 }, memory);
    return buildDashboardView(inputs({ inspect })).machine!.memAvailableBytes / 1024 ** 3;
  };
  const gib = (limit: number, usage: number) => ({ cgroupMemoryLimitBytes: limit * 1024 ** 3, cgroupMemoryUsageBytes: usage * 1024 ** 3 });
  assert.deepEqual([available(gib(2, 1.5)), available(gib(16, 1)), available(gib(2, 3))], [0.5, 8, 0]);
  assert.deepEqual([available({}), available({ cgroupMemoryLimitBytes: null, cgroupMemoryUsageBytes: 5 })], [8, 8]);
});
