/**
 * load-lock TUI plugin for OpenCode V2 — live lock-status dashboard (issue #10).
 *
 * Companion to the main SDK plugin (src/adapters/opencode/plugin.ts, which
 * owns tools/policy/wakeups and stays unchanged). Exposed through the
 * package's "./tui" export; the OpenCode TUI loads it automatically beside
 * the main plugin (see the plugin guide's "Publish and load" section).
 *
 * Surfaces:
 *  - "load-lock.dashboard" session panel: pools with capacity vs in-use,
 *    holder cards (label, reason, phase, pid/pgid, age, lease deadline),
 *    offer cards with claim-window countdown, FIFO queue positions,
 *    paused requests, the recent event feed, and the inspect_machine panel
 *  - a home.footer.status indicator summarizing the heavy pool (home screen)
 *  - a clickable sidebar.footer widget with the same summary (session
 *    screens) — onMouseDown opens the dashboard; the two slots render on
 *    disjoint surfaces, so this is not a double-render
 *  - /load-lock (palette + slash command) opens the panel IN-WINDOW via
 *    presentation: "panel" instead of fullscreen (deliberately NOT bound to
 *    any key — see the "no global key binding" comment in the keymap layer)
 *  - 'r' resync, 'x' force-release, and 'Esc' close while the panel is open;
 *    force-release is an admin action gated behind an explicit select +
 *    confirm dialog
 *
 * The viewer is read-only and light: it only ever READS daemon state
 * (status / events / inspect / watch) and never acquires a permit itself.
 *
 * Reactivity note: this file is compiled by plain tsc (no Solid babel
 * preset), so JSX expressions evaluate eagerly instead of becoming reactive
 * getters. All liveness therefore flows through ONE keyed <Show> boundary
 * (created with explicit property getters) that is recreated whenever the
 * feed emits a new view snapshot or the 1s countdown tick fires; below
 * that boundary, eager evaluation is exactly the semantics we want.
 */
import type { Plugin } from "@opencode/plugin/tui";
import type { Context, PanelInput, PanelPresentation } from "@opencode/plugin/tui/context";
import { createComponent, createSignal, Show } from "solid-js";
import type { MouseEvent, RGBA } from "@opentui/core";
import type { JSX } from "@opentui/solid";
import { LLClient } from "../../shared/client.js";
import { DashboardFeed } from "../../dashboard/feed.js";
import { renderFrame, type Role } from "../../dashboard/frame.js";
import type { DashboardView, HolderCard } from "../../dashboard/view.js";
import { fmtDuration } from "../../shared/text.js";

const PANEL_NAME = "load-lock.dashboard";

/**
 * The dashboard opens as an in-window panel ("panel" is the SDK's in-window
 * PanelPresentation; "fullscreen" takes over the whole TUI). Exported so
 * tests can pin the choice (issue #24).
 */
export const PANEL_PRESENTATION: PanelPresentation = "panel";

// ---------------------------------------------------------------- theme

/**
 * Semantic colors from the resolved TUI theme (RGBA tokens; @opentui
 * renderables accept both RGBA and CSS color strings).
 */
type ThemeFg = Record<Role, RGBA>;

function themeFg(t: Context["theme"]): ThemeFg {
  return {
    base: t.text.base,
    dim: t.text.muted,
    accent: t.text.feedback.info.base,
    good: t.text.feedback.success.base,
    warn: t.text.feedback.warning.base,
    bad: t.text.feedback.error.base,
  };
}

// ---------------------------------------------------------------- body

const PANEL_HINTS = ["r resync · x force-release (admin, confirm required) · Esc closes · read-only viewer — never acquires a permit"];

function PanelBody(v: DashboardView, panel: PanelInput, ctx: Context): JSX.Element {
  const f = themeFg(ctx.theme);
  const lines = renderFrame(v, (panel.width || 100) - 2, Infinity, PANEL_HINTS);
  return (
    <box>
      <>
        {lines.map((line) => (
          <text>
            {line.map((s) => (
              <span style={{ fg: f[s.role] }}>{s.text}</span>
            ))}
          </text>
        ))}
      </>
    </box>
  );
}

// ---------------------------------------------------------------- glance

/**
 * Health of the at-a-glance summary: "down" when the connection to the daemon
 * is lost, "idle" when there is no pool to judge yet.
 */
export type GlanceHealth = "good" | "warn" | "down" | "idle";

/** Render-ready at-a-glance summary (pure; unit-tested). */
export interface PoolGlance {
  /** e.g. "2/3·Q1·P2": used/capacity, or "2 auto" when the capacity does not decide, then queue/paused counts. */
  text: string;
  health: GlanceHealth;
}

/**
 * One-line heavy-pool summary shared by the home footer indicator and the
 * sidebar widget, so both surfaces always agree. Prefers the "heavy" pool
 * and falls back to the first pool for custom configurations. Without live
 * data it says so in words, with the age of the figures it still shows.
 */
export function poolGlance(v: DashboardView): PoolGlance {
  const pool = v.pools.find((p) => p.pool === "heavy") ?? v.pools[0];
  const bits: string[] = [];
  if (pool) {
    bits.push(pool.fixed ? `${pool.used}/${pool.capacity}` : `${pool.holders.length + pool.offers.length} auto`);
    if (pool.queue.length) bits.push(`Q${pool.queue.length}`);
    if (pool.paused.length) bits.push(`P${pool.paused.length}`);
  }
  const figures = bits.join("·");
  if (v.state !== "live") {
    const state = v.state === "down" ? "daemon down" : `${v.state}…`;
    const last = figures && v.staleMs !== undefined ? ` (${figures}, ${fmtDuration(v.staleMs)} ago)` : "";
    return { text: state + last, health: v.state === "connecting" ? "idle" : "down" };
  }
  if (!pool) return { text: "no pools", health: "idle" };
  const busy = (pool.fixed && pool.capacity > 0 && pool.used >= pool.capacity) || pool.overBy > 0 || pool.queue.length > 0;
  return { text: figures, health: busy ? "warn" : "good" };
}

const HEALTH_ROLE: Record<GlanceHealth, Role> = { good: "good", warn: "warn", down: "bad", idle: "dim" };

function MiniIndicator(v: DashboardView, ctx: Context): JSX.Element {
  const g = poolGlance(v);
  return <text fg={themeFg(ctx.theme)[HEALTH_ROLE[g.health]]}>{`lock ${g.text}`}</text>;
}

/**
 * Right-sidebar widget: the same glance summary plus a "click to open"
 * affordance. Click support is contract-level (opentui enables mouse and
 * bubbles mouse-down events to slot renderables); terminals that don't
 * deliver mouse events can still open the dashboard via the /load-lock
 * slash command (or the command palette) named on the hint line.
 */
function SidebarWidget(v: DashboardView, ctx: Context): JSX.Element {
  const f = themeFg(ctx.theme);
  const openDashboard = (e: MouseEvent) => {
    if (e.button !== 0) return; // 0 = MouseButton.LEFT; ignore other buttons
    ctx.ui.panel.open(PANEL_NAME, { presentation: PANEL_PRESENTATION });
  };
  const g = poolGlance(v);
  const shortcut = ctx.keymap.shortcuts("load-lock.dashboard.open")[0];
  const hint = shortcut ? `${shortcut} / click opens dashboard` : "/load-lock or click opens dashboard";
  return (
    <box onMouseDown={openDashboard}>
      <text fg={f[HEALTH_ROLE[g.health]]}>{`load-lock ${g.text}`}</text>
      <text fg={f.dim}>{hint}</text>
    </box>
  );
}

// --------------------------------------------------------- force-release

/** The question asked before a force-release: whose permit it is, and what for. */
export function forceReleaseMessage(h: HolderCard): string {
  return (
    `Reclaim the permit of ${h.agent} (${h.requestId.slice(0, 14)}), held ${fmtDuration(h.heldMs)} for: ${h.reason}? ` +
    `Its owner may still be mid-build; this is a last-resort recovery action.`
  );
}

// ---------------------------------------------------------------- plugin

const plugin: Plugin.Definition = {
  id: "load-lock.tui",
  setup(ctx: Context) {
    const [view, setView] = createSignal<DashboardView | null>(null);
    // driftSurface "opencode": when this session's copy is older than the
    // PATH CLI, the hint says to restart opencode (plugins never hot-reload).
    const feed = new DashboardFeed(new LLClient(), { driftSurface: "opencode" });
    feed.onChange = () => setView(feed.view());
    feed.onState = () => setView(feed.view());
    void feed.start().catch(() => {
      /* daemon down; the reconnect loop keeps retrying and will go live
         once one runs — start() only reports the FIRST connect failure */
    });

    // Local countdown tick: produces a fresh snapshot once per second so
    // ages/deadlines advance even between daemon events.
    const tick = setInterval(() => setView(feed.view()), 1000);
    tick.unref?.();

    const panelOpen = () => ctx.ui.panel.current()?.name === PANEL_NAME;

    // Esc-close gate: only when OUR panel is the current one and no dialog is
    // on top. Dialogs (select/confirm/command palette) push the host's "modal"
    // keymap mode; in any mode other than the documented default "base"
    // (KeymapLayer.mode), this command stays unreachable so Esc keeps its
    // native meaning there — cancelling the dialog — instead of closing the
    // panel underneath it. ctx.ui.panel.close() closes only this plugin's panel.
    const escClosesPanel = () => panelOpen() && ctx.keymap.mode.current() === "base";

    // ------------------------------------------------------ force-release
    async function forceReleaseFlow(): Promise<void> {
      const holders = feed.view().pools.flatMap((p) => p.holders);
      if (!holders.length) {
        ctx.ui.toast.show({ message: "load-lock: no held permits to release", variant: "info" });
        return;
      }
      const pick = await ctx.ui.dialog.select({
        title: "Force-release a permit (admin)",
        placeholder: "Select holder",
        options: holders.map((h) => ({
          title: `${h.agent} (${h.requestId.slice(0, 14)})`,
          description: `${h.phaseLabel}${h.pid !== undefined ? ` · pid ${h.pid}` : ""} · held ${fmtDuration(h.heldMs)} · ${h.reason}`,
          value: h.requestId,
        })),
      });
      const holder = holders.find((h) => h.requestId === pick);
      if (!holder) return;
      const confirmed = await ctx.ui.dialog.confirm({
        title: "Force-release permit",
        message: forceReleaseMessage(holder),
        label: { confirm: "Force-release", cancel: "Cancel" },
      });
      if (confirmed !== true) return;
      try {
        await feed.forceRelease(holder.requestId);
        ctx.ui.toast.show({ message: `load-lock: force-released ${holder.requestId.slice(0, 14)}`, variant: "warning" });
      } catch (e) {
        ctx.ui.toast.show({ message: `load-lock: force-release failed: ${String(e)}`, variant: "error" });
      }
    }

    // ----------------------------------------------------------- keymap
    ctx.keymap.layer(() => ({
      mode: "global",
      priority: 5,
      commands: [
        {
          id: "load-lock.dashboard.open",
          title: "load-lock: open the lock-status dashboard",
          group: "load-lock",
          // NO global key binding, on purpose (issue #28):
          //
          // 1. Never bind unmodified single letters or letter sequences
          //    (the old "gl") at global scope: while the keymap engine waits
          //    for the next key of a sequence it swallows the prefix, so
          //    plain "g" never reached the composer. Modifier chords don't
          //    have this problem.
          // 2. The obvious chord, ctrl+g, is already the host's documented
          //    default binding for session.first ("Navigate to first
          //    message", bound to ctrl+g,home,alt+home in opencode >=
          //    2.0.32); our layer is mode "global" + priority 5 and would
          //    shadow it. Rather than shadow the host or pick another
          //    unmodified key, the command ships unbound: the sidebar
          //    widget (click), the command palette, and the /load-lock
          //    slash command remain as entry points.
          palette: true,
          slash: { name: "load-lock", aliases: ["lock", "ll"] },
          run: () => {
            ctx.ui.panel.open(PANEL_NAME, { presentation: PANEL_PRESENTATION });
          },
        },
        {
          id: "load-lock.dashboard.close",
          title: "load-lock: close the lock-status dashboard",
          group: "load-lock",
          bind: "escape",
          enabled: escClosesPanel,
          run: () => {
            ctx.ui.panel.close();
          },
        },
        {
          id: "load-lock.dashboard.resync",
          title: "load-lock: resync the dashboard",
          group: "load-lock",
          // Unmodified letters, only while OUR panel is open. It opens beside
          // the session, and the plugin API does not say whether the composer
          // still takes keys then. 'x' releases nothing by itself: it opens a
          // choice, then a confirm that names the agent and its reason.
          bind: "r",
          enabled: panelOpen,
          run: () => {
            void feed.reload().catch(() => {});
          },
        },
        {
          id: "load-lock.dashboard.force-release",
          title: "load-lock: force-release a permit (admin)",
          group: "load-lock",
          bind: "x",
          enabled: panelOpen,
          run: () => {
            void forceReleaseFlow();
          },
        },
      ],
    }));

    // ------------------------------------------------------------ slots
    // Session panel contribution: renders only when our name is selected.
    const offPanel = ctx.ui.slot({
      append: "session.panel",
      render: (panel: PanelInput) =>
        createComponent(Show, {
          get when() {
            return panel.name === PANEL_NAME ? (view() ?? false) : false;
          },
          keyed: true,
          children: (v: DashboardView) => PanelBody(v, panel, ctx),
        } as never) as unknown as JSX.Element,
    });

    // Home footer mini indicator (heavy pool summary).
    const offFooter = ctx.ui.slot({
      append: "home.footer.status",
      render: () =>
        createComponent(Show, {
          get when() {
            return view() ?? false;
          },
          keyed: true,
          children: (v: DashboardView) => MiniIndicator(v, ctx),
        } as never) as unknown as JSX.Element,
    });

    // Right-sidebar at-a-glance widget (session screens). The sidebar.footer
    // slot pins it at the bottom of the sidebar so it stays visible even
    // when the session list is long. Disjoint from the home footer above,
    // so the two indicators never render on the same screen.
    const offSidebar = ctx.ui.slot({
      append: "sidebar.footer",
      render: () =>
        createComponent(Show, {
          get when() {
            return view() ?? false;
          },
          keyed: true,
          children: (v: DashboardView) => SidebarWidget(v, ctx),
        } as never) as unknown as JSX.Element,
    });

    return () => {
      if (tick) clearInterval(tick);
      offPanel();
      offFooter();
      offSidebar();
      void feed.stop();
    };
  },
};

export default plugin;
