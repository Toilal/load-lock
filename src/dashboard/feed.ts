/**
 * DashboardFeed: live, reconnecting state feed for dashboard surfaces.
 *
 * - Subscribes `watch("*")` on the daemon and keeps a rolling window of
 *   recent events (deduplicated by event id).
 * - On daemon loss/restart: reconnects with backoff, resubscribes, and
 *   resumes from its event cursor. A daemon restart resets event ids;
 *   that is detected (see shared/event-cursor.ts), the history is replaced
 *   by the new daemon's, and the view gains a "daemon restarted" note.
 * - Starts no daemon, so that one stopped on purpose stays so. Only an action of
 *   the user (forceRelease) may start one.
 * - Says `down` after FAILURES_BEFORE_DOWN failed attempts in a row. It keeps
 *   retrying.
 * - Pulls `status` after each event burst (debounced) and a slow periodic
 *   refresh keeps heartbeat-driven fields (untracked lease deadlines)
 *   honest. It comes more often while the use of a job is shown. No polling
 *   storm: event-driven by design.
 *
 * Read-only: it never acquires a permit; dashboards are light work.
 */
import { setTimeout as delay } from "node:timers/promises";
import type * as P from "../shared/protocol.js";
import type { RequestOptions } from "../shared/client.js";
import { pullNewEvents, type EventCursor, type NewEvents } from "../shared/event-cursor.js";
import { buildDashboardView, type DashboardView, type FeedState } from "./view.js";
import { detectInstallDrift, type InstallDrift } from "../shared/installs.js";

/** Structural subset of LLClient the feed needs (LLClient satisfies it). */
export interface FeedClient {
  connect(opts: { spawnDaemon: false }): Promise<void>;
  request<T = any>(method: string, params?: Record<string, unknown>, opts?: RequestOptions): Promise<T>;
  watch(agentId: string, onEvent: (ev: Record<string, unknown>) => void, opts: { reconnect: false; spawnDaemon: false }): Promise<void>;
  onDisconnect(cb: () => void): unknown;
  close(): void;
}

export interface FeedOptions {
  /** Rolling event history length (default 60). */
  eventHistory?: number;
  /** Slow safety refresh while live (default 15_000 ms; 0 disables). */
  slowRefreshMs?: number;
  /** Ask for the job of each holder (default false). */
  jobs?: boolean;
  /** The refresh while a holder has a job, when they are asked for (default 2_000 ms; 0 disables). */
  jobRefreshMs?: number;
  /** Debounce window for post-event status pulls (default 40 ms). */
  refreshDebounceMs?: number;
  /** Inspect refresh cadence (default 60_000 ms). */
  inspectEveryMs?: number;
  /** Reconnect backoff base (default 250 ms). */
  reconnectBaseMs?: number;
  /**
   * How often to re-check install drift between this running copy and the
   * PATH-resolved `load-lock` CLI (default 15_000 ms; 0 disables). A harness
   * that loads plugin code once at startup keeps running the OLD copy after
   * an update — this makes that visible on the dashboard (issue #39).
   */
  driftCheckMs?: number;
  /**
   * Wording of the drift hint: "opencode" says "restart opencode to pick up
   * vX" (the plugin cannot hot-reload), "cli" (default) says the running
   * copy is stale relative to the PATH CLI.
   */
  driftSurface?: "cli" | "opencode";
}

const DEFAULTS = {
  eventHistory: 60,
  slowRefreshMs: 15_000,
  jobs: false,
  jobRefreshMs: 2_000,
  refreshDebounceMs: 40,
  inspectEveryMs: 60_000,
  reconnectBaseMs: 250,
  driftCheckMs: 15_000,
  driftSurface: "cli" as const,
};

const FAILURES_BEFORE_DOWN = 3;

export class DashboardFeed {
  private client: FeedClient;
  private opts: Required<FeedOptions>;
  /** The history up to `cursor`, all from one daemon. */
  private events: P.MachineEvent[] = [];
  private cursor: EventCursor = { id: 0 };
  /** Events pushed while the history is not known up to them: applied after the next pull. Null once synced. */
  private pushed: P.MachineEvent[] | null = [];
  private syncing: Promise<void> = Promise.resolve();
  private status: P.StatusResult | null = null;
  private inspect: P.InspectResult | null = null;
  private inspectAt = 0;
  private lastSyncAt = 0;
  private state: FeedState = "connecting";
  private restartNote: string | undefined;
  private daemonStartedAt = 0;
  private refreshTimer: NodeJS.Timeout | null = null;
  private slowTimer: NodeJS.Timeout | null = null;
  private jobTimer: NodeJS.Timeout | null = null;
  private driftTimer: NodeJS.Timeout | null = null;
  private drift: InstallDrift | null = null;
  private stopped = false;
  /** Aborted to end the wait between two attempts. */
  private waiting: AbortController | null = null;
  /** Whether the connection was lost since the attempt that made it. */
  private dropped = false;
  /** Failed attempts since the feed was last live. */
  private failures = 0;
  /** Why the last attempt failed. Unset once live. */
  private problem: string | undefined;
  private unsub: (() => void) | null = null;
  private connecting: Promise<void> | null = null;
  private viewSeq = 0;
  /** daemonVersion seen at the previous resync — powers the "restarted onto" note. */
  private lastDaemonVersion: string | undefined;

  /** Fired whenever the rendered view might have changed (state or data). */
  onChange?: () => void;
  /** Fired on connection-state transitions. */
  onState?: (s: FeedState) => void;

  constructor(client: FeedClient, opts: FeedOptions = {}) {
    this.client = client;
    this.opts = { ...DEFAULTS, ...opts };
  }

  currentState(): FeedState {
    return this.state;
  }

  /** A request that starts no daemon. */
  private ask = <T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
    this.client.request<T>(method, params, { spawnDaemon: false });

  private setState(s: FeedState): void {
    if (this.state === s) return;
    this.state = s;
    try {
      this.onState?.(s);
    } catch {
      /* consumer error */
    }
    this.emitChange();
  }

  private emitChange(): void {
    this.viewSeq++;
    try {
      this.onChange?.();
    } catch {
      /* consumer error */
    }
  }

  /** Connect, subscribe, and pull an initial full snapshot. */
  async start(): Promise<void> {
    this.stopped = false;
    this.unsub =
      typeof this.client.onDisconnect === "function"
        ? ((this.client.onDisconnect(() => void this.handleDisconnect()) as any) ?? undefined)
        : null;
    // Timers are installed BEFORE the first connect: a failed initial
    // connect must not leave the feed without its slow-refresh/drift
    // timers once the reconnect loop eventually recovers (issue #39 H3).
    this.slowTimer =
      this.opts.slowRefreshMs > 0
        ? setInterval(() => {
            if (this.state === "live") void this.refresh().catch(() => {});
          }, this.opts.slowRefreshMs)
        : null;
    this.slowTimer?.unref?.();
    this.jobTimer =
      this.opts.jobs && this.opts.jobRefreshMs > 0
        ? setInterval(() => {
            if (this.state === "live" && this.status?.pools.some(({ holders }) => holders.some((h) => h.running))) void this.refresh().catch(() => {});
          }, this.opts.jobRefreshMs)
        : null;
    this.jobTimer?.unref?.();
    this.driftTimer =
      this.opts.driftCheckMs > 0
        ? setInterval(() => {
            void this.refreshDrift();
          }, this.opts.driftCheckMs)
        : null;
    this.driftTimer?.unref?.();
    void this.refreshDrift();
    try {
      await this.connectAndSync();
    } catch (e) {
      // No socket was attached, so no close event will start the reconnect
      // loop (#39). It owns recovery; start() still reports the failure.
      this.attemptFailed(e);
      void this.reconnectLoop();
      throw e;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.waiting?.abort();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.slowTimer) clearInterval(this.slowTimer);
    if (this.jobTimer) clearInterval(this.jobTimer);
    if (this.driftTimer) clearInterval(this.driftTimer);
    this.refreshTimer = null;
    this.slowTimer = null;
    this.jobTimer = null;
    this.driftTimer = null;
    this.unsub?.();
    this.unsub = null;
    this.client.close();
  }

  private async connectAndSync(): Promise<void> {
    await this.client.connect({ spawnDaemon: false });
    this.dropped = false;
    this.pushed = [];
    await this.client.watch("*", (ev) => this.handleEvent(ev), { reconnect: false, spawnDaemon: false });
    await this.resync();
    if (this.dropped) throw new Error("the daemon closed the connection");
    this.failures = 0;
    this.problem = undefined;
    this.setState("live");
  }

  private attemptFailed(e: unknown): void {
    if (this.stopped) return;
    this.failures++;
    this.problem = e instanceof Error ? e.message : String(e);
    this.setState(this.failures >= FAILURES_BEFORE_DOWN ? "down" : "reconnecting");
  }

  /** What a user asks for: a full snapshot, or an attempt to reconnect at once. */
  async reload(): Promise<void> {
    if (this.state === "live") await this.resync();
    else this.waiting?.abort();
  }

  /** Full snapshot: status + events since cursor (+ inspect if stale). One runs at a time. */
  resync(): Promise<void> {
    const run = this.syncing.then(() => this.sync());
    this.syncing = run.catch(() => {});
    return run;
  }

  /**
   * A daemon restart shows in the event pull, or in `startedAt` for a daemon
   * that gives no epoch; the history is then the new daemon's only. Nothing
   * changes until every pull has succeeded.
   */
  private async sync(): Promise<void> {
    if (this.stopped) return;
    const wasSynced = this.pushed === null;
    this.pushed ??= [];
    let status: P.StatusResult;
    let pulled: NewEvents;
    try {
      [status, pulled] = await Promise.all([
        this.ask<P.StatusResult>("status", { jobs: this.opts.jobs }),
        pullNewEvents({ request: this.ask }, this.cursor),
      ]);
      const startedAt = status.daemon?.startedAt;
      if (!pulled.restarted && this.daemonStartedAt !== 0 && startedAt !== undefined && startedAt !== this.daemonStartedAt) {
        pulled = { ...(await pullNewEvents({ request: this.ask }, { id: 0 })), restarted: true };
      }
    } catch (e) {
      if (wasSynced) this.applyPushed();
      throw e;
    }
    this.setStatus(status);
    this.daemonStartedAt = status.daemon?.startedAt ?? 0;
    let restartNote: string | undefined;
    if (pulled.restarted) {
      const pid = status.daemon?.pid ?? "?";
      const newVersion = status.daemon?.daemonVersion;
      // Issue #39 (deliverable d): when the v1.3.0 handshake reports a
      // DIFFERENT version than the daemon we were talking to, say which
      // version the daemon restarted onto (e.g. after an update).
      if (this.lastDaemonVersion && newVersion && newVersion !== this.lastDaemonVersion) {
        restartNote = `daemon restarted onto v${newVersion} (was v${this.lastDaemonVersion}; pid ${pid}); event history re-synced`;
      } else {
        restartNote = `daemon restarted (pid ${pid}); event history re-synced`;
      }
      this.events = [];
    }
    this.append(pulled.events, pulled.cursor);
    this.applyPushed();
    this.lastDaemonVersion = status.daemon?.daemonVersion;
    this.restartNote = restartNote;
    if (this.inspectAt === 0 || Date.now() - this.inspectAt > this.opts.inspectEveryMs) {
      await this.refreshInspect();
    }
    this.emitChange();
  }

  private setStatus(status: P.StatusResult): void {
    this.status = status;
    this.lastSyncAt = Date.now();
  }

  /** Status-only pull (used after event bursts; keeps inspect cached). */
  async refresh(): Promise<void> {
    if (this.stopped) return;
    try {
      this.setStatus(await this.ask<P.StatusResult>("status", { jobs: this.opts.jobs }));
    } catch (e) {
      if ((e as P.ProtocolError)?.code === "unavailable") {
        void this.handleDisconnect();
        return;
      }
      throw e;
    }
    if (Date.now() - this.inspectAt > this.opts.inspectEveryMs) await this.refreshInspect();
    this.emitChange();
  }

  private async refreshInspect(): Promise<void> {
    try {
      this.inspect = await this.ask<P.InspectResult>("inspect");
      this.inspectAt = Date.now();
    } catch {
      /* inspect is best-effort; status carries the essential state */
    }
  }

  private handleEvent(raw: Record<string, unknown>): void {
    // Not an event, but the confirmation of the subscription. The bound it
    // carries is not a cursor: the events before it are still to be pulled.
    if (raw.type === "watch_started") return;
    const ev = raw as unknown as P.MachineEvent;
    if (this.pushed) this.pushed.push(ev);
    else this.applyPush(ev);
    // Coalesce bursts: one status pull per debounce window.
    if (!this.refreshTimer) {
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null;
        void this.refresh().catch(() => {
          /* reconnect loop owns recovery */
        });
      }, this.opts.refreshDebounceMs);
      this.refreshTimer.unref?.();
    }
    this.emitChange();
  }

  private applyPushed(): void {
    const pushed = this.pushed ?? [];
    this.pushed = null;
    for (const ev of pushed) this.applyPush(ev);
  }

  private applyPush(ev: P.MachineEvent): void {
    if (typeof ev.id === "number" && ev.id > this.cursor.id) this.append([ev], { ...this.cursor, id: ev.id });
  }

  private append(evs: P.MachineEvent[], cursor: EventCursor): void {
    this.events = [...this.events, ...evs].slice(-this.opts.eventHistory);
    this.cursor = cursor;
  }

  private handleDisconnect(): void {
    // The next daemon to answer may not be the one that pushed them.
    if (this.pushed) this.pushed = [];
    this.dropped = true;
    if (this.stopped || this.state !== "live") return;
    this.setState("reconnecting");
    void this.reconnectLoop();
  }

  private async reconnectLoop(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      let attempt = 0;
      while (!this.stopped) {
        const wait = Math.min(this.opts.reconnectBaseMs * 2 ** Math.min(attempt, 5), 8_000);
        if (attempt > 0) {
          this.waiting = new AbortController();
          await delay(wait, undefined, { signal: this.waiting.signal }).catch(() => {});
        }
        if (this.stopped) break;
        attempt++;
        try {
          await this.connectAndSync();
          this.connecting = null;
          return;
        } catch (e) {
          this.attemptFailed(e);
        }
      }
      this.connecting = null;
    })();
    return this.connecting;
  }

  /**
   * Admin force-release. Callers MUST gate this behind their own explicit
   * confirm step — the feed itself never initiates destructive actions.
   * Returns the reclaimed request's one-line description for toasts.
   */
  async forceRelease(requestId: string): Promise<void> {
    try {
      await this.client.request<{ ok: boolean }>("admin_release", { requestId });
    } finally {
      await this.reload().catch(() => {});
    }
  }

  /**
   * Re-probe install drift (running copy vs PATH-resolved CLI) and surface
   * it on the next view. Public so surfaces can trigger it on demand
   * (e.g. right after a plugin's panel regains focus).
   */
  refreshDrift(): void {
    if (this.stopped || this.opts.driftCheckMs === 0) return;
    try {
      this.drift = detectInstallDrift();
    } catch {
      this.drift = null;
    }
    this.emitChange();
  }

  /** Render-ready snapshot; countdowns are computed at `now`. */
  view(now = Date.now()): DashboardView {
    return buildDashboardView({
      status: this.status,
      inspect: this.inspect,
      events: this.events,
      latestEventId: this.cursor.id,
      state: this.state,
      problem: this.problem,
      lastSyncAt: this.lastSyncAt,
      daemonRestartNote: this.restartNote,
      installDrift: this.drift,
      driftSurface: this.opts.driftSurface,
      now,
    });
  }
}
