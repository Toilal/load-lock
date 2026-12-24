/**
 * TUI plugin tests (issue #24): the at-a-glance summary behind the
 * home.footer.status indicator and the new clickable sidebar.footer widget.
 *
 * What is testable here without a TUI host:
 *  - the compiled plugin module loads headless (its runtime imports are
 *    only @opencode/plugin/tui, solid-js, and the shared client/feed —
 *    @opentui/* are type-only) and self-describes as "load-lock.tui"
 *  - the dashboard opens via the in-window PanelPresentation ("panel",
 *    never fullscreen), pinned by the exported PANEL_PRESENTATION constant
 *  - poolGlance(): the pure summary (text + health) both indicator
 *    surfaces share, and the question asked before a force-release
 *
 * What is NOT testable here: actual slot rendering, mouse delivery in a
 * live terminal, and panel.open behavior — those are live-verified in a
 * real OpenCode session and documented in the PR (see docs/ updates).
 * plugin.setup() is deliberately NOT invoked: it starts a DashboardFeed
 * against a real daemon and would spawn/connect outside test isolation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import tui, { forceReleaseMessage, PANEL_PRESENTATION, poolGlance } from "../adapters/opencode/tui.js";
import type { DashboardView, FeedState, PoolView } from "../dashboard/view.js";

// ------------------------------------------------------------- fixtures

function poolView(over: Partial<PoolView> = {}): PoolView {
  return {
    pool: "heavy",
    capacity: 3,
    used: 1,
    heldWeight: 1,
    offeredWeight: 0,
    free: 2,
    overBy: 0,
    utilization: 1 / 3,
    holders: [],
    offers: [],
    queue: [],
    paused: [],
    ...over,
  };
}

function view(pools: PoolView[], state: FeedState = "live", over: Partial<DashboardView> = {}): DashboardView {
  return {
    now: 1_760_000_000_000,
    state,
    hasStatus: true,
    daemon: null,
    pools,
    events: [],
    latestEventId: 0,
    machine: null,
    lastSyncAt: 1_760_000_000_000,
    ...over,
  };
}

// ------------------------------------------------------ module contract

test("tui plugin module loads headless and self-describes", () => {
  assert.ok(tui, "default export exists");
  // @opencode/plugin's define() is a passthrough, so the raw shape is
  // visible without a TUI host.
  const anyTui = tui as unknown as { id?: string };
  assert.equal(anyTui.id, "load-lock.tui");
});

test("dashboard opens in-window: PANEL_PRESENTATION is \"panel\"", () => {
  // PanelPresentation is exactly "panel" | "fullscreen"; "panel" is the
  // in-window presentation (issue #24 requirement 1).
  assert.equal(PANEL_PRESENTATION, "panel");
});

// ------------------------------------------------------------ poolGlance

test("poolGlance reports bits and health per pool state", () => {
  const healthy = poolGlance(view([poolView({ used: 1, capacity: 3 })]));
  assert.deepEqual(healthy, { text: "1/3", health: "good" });

  const full = poolGlance(view([poolView({ used: 3, capacity: 3, free: 0, utilization: 1 })]));
  assert.deepEqual(full, { text: "3/3", health: "warn" });

  const queued = poolGlance(
    view([poolView({ used: 1, capacity: 3, queue: [{} as never, {} as never] })]),
  );
  assert.deepEqual(queued, { text: "1/3·Q2", health: "warn" });

  const paused = poolGlance(
    view([poolView({ used: 1, capacity: 3, paused: [{} as never] })]),
  );
  // paused shows in bits but does not degrade health on its own
  assert.deepEqual(paused, { text: "1/3·P1", health: "good" });

  const over = poolGlance(view([poolView({ used: 5, capacity: 3, free: 0, overBy: 2, utilization: 1 })]));
  assert.deepEqual(over, { text: "5/3", health: "warn" });

  const closed = { capacity: 0, free: 0, utilization: 1 };
  assert.deepEqual(poolGlance(view([poolView({ ...closed, used: 2, overBy: 2 })])), { text: "2/0", health: "warn" });
  assert.deepEqual(poolGlance(view([poolView({ ...closed, used: 0 })])), { text: "0/0", health: "good" });
});

test("poolGlance prefers the heavy pool and tolerates missing pools", () => {
  const heavy = poolGlance(
    view([
      poolView({ pool: "gpu-heavy", used: 1, capacity: 1 }),
      poolView({ pool: "heavy", used: 0, capacity: 3, free: 3, utilization: 0 }),
    ]),
  );
  assert.deepEqual(heavy, { text: "0/3", health: "good" });

  // custom configs: falls back to the first pool when no "heavy" exists
  const fallback = poolGlance(view([poolView({ pool: "build", used: 2, capacity: 2, free: 0, utilization: 1 })]));
  assert.deepEqual(fallback, { text: "2/2", health: "warn" });

  assert.deepEqual(poolGlance(view([])), { text: "no pools", health: "idle" });
});

test("poolGlance says in words that the data is not live, and how old it is", () => {
  const queue = [{} as never];
  const stale = { staleMs: 40_000 };
  assert.deepEqual(poolGlance(view([poolView({ queue })], "reconnecting", stale)), { text: "reconnecting… (1/3·Q1, 40s ago)", health: "down" });
  assert.deepEqual(poolGlance(view([poolView()], "down", stale)), { text: "daemon down (1/3, 40s ago)", health: "down" });

  const none = { hasStatus: false };
  assert.deepEqual(poolGlance(view([], "connecting", none)), { text: "connecting…", health: "idle" });
  assert.deepEqual(poolGlance(view([], "reconnecting", none)), { text: "reconnecting…", health: "down" });
  assert.deepEqual(poolGlance(view([], "down", none)), { text: "daemon down", health: "down" });
});

test("the force-release question names the agent and the reason", () => {
  const message = forceReleaseMessage({
    requestId: "req_0123456789abcdef",
    pool: "heavy",
    agent: "claude-verify",
    agentId: "a",
    reason: "docker build",
    weight: 1,
    phase: "running_untracked",
    phaseLabel: "running (untracked)",
    heldMs: 65_000,
  });
  assert.match(message, /claude-verify \(req_0123456789\), held 1m 05s for: docker build\?/);
});
