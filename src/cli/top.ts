/**
 * `load-lock dashboard` (hidden compat alias: `load-lock top`) — portable,
 * zero-dependency full-screen terminal dashboard for the machine-wide
 * budget. Uses the library's own client + protocol
 * (never scrapes CLI output); live updates come from the `watch` event
 * stream, with reconnect + event-cursor resume across daemon restarts.
 *
 * Read-only. The viewer itself is light work — it never acquires a permit.
 */
import { DashboardFeed } from "../dashboard/feed.js";
import { lineText, renderFrame, type Role, type Segment } from "../dashboard/frame.js";
import { LLClient } from "../shared/client.js";

export interface TopOptions {
  /** Render one frame and exit (also implied when stdout is not a TTY). */
  once?: boolean;
  /** Local re-render cadence for countdowns (default 500 ms). */
  tickMs?: number;
}

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const ALT_SCREEN = "\x1b[?1049h";
const LEAVE_ALT = "\x1b[?1049l";
/** A line with wide characters is cut by the terminal instead of taking two rows. */
const NO_WRAP = "\x1b[?7l";
const WRAP = "\x1b[?7h";
const HOME = "\x1b[H";
const CLEAR_LINE_END = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";

const SGR: Record<Role, string> = { base: "", dim: "2", accent: "36", good: "32", warn: "33", bad: "31" };

const HINTS = [
  "q quit · r resync · read-only viewer — light work, never acquires a permit",
  "force-release is an admin action gated behind an explicit confirm (not available here; use the OpenCode panel or load-lock recover force-release)",
];

const colored = ({ text, role }: Segment): string => (SGR[role] ? `\x1b[${SGR[role]}m${text}\x1b[0m` : text);

export async function topCommand(opts: TopOptions = {}): Promise<void> {
  const once = opts.once || !process.stdout.isTTY;
  const client = new LLClient();
  const feed = new DashboardFeed(client);
  try {
    if (once) {
      await feed.start();
      const frame = renderFrame(feed.view(), process.stdout.columns || 100);
      process.stdout.write(frame.map(lineText).join("\n") + "\n");
      return;
    }
    // The feed retries a start that fails, and the frame says why it did.
    void feed.start().catch(() => {});
    await runLive(feed, opts);
  } finally {
    await feed.stop();
  }
}

async function runLive(feed: DashboardFeed, opts: TopOptions): Promise<void> {
  const out = process.stdout;
  const tickMs = Math.max(100, opts.tickMs ?? 500);
  const style = process.env.NO_COLOR ? (s: Segment) => s.text : colored;
  let stopped = false;
  let painted = "";

  const paint = () => {
    // Clearing the line end with the cursor on the last column would erase that column.
    const width = (out.columns || 100) - 1;
    const frame = renderFrame(feed.view(), width, out.rows || 40, HINTS);
    const body = frame.map((line) => line.map(style).join("") + CLEAR_LINE_END).join("\n");
    if (body === painted) return;
    painted = body;
    out.write(HOME + body + CLEAR_BELOW);
  };

  // The feed signals change asynchronously; the tick loop below repaints on
  // every tick anyway (cheap string render) so new events and countdowns
  // both appear promptly without a paint storm per event burst.

  out.write(ALT_SCREEN + HIDE_CURSOR + NO_WRAP);
  process.stdin.setRawMode?.(true);
  process.stdin.resume();

  const restore = () => {
    process.stdin.setRawMode?.(false);
    out.write(WRAP + SHOW_CURSOR + LEAVE_ALT);
  };

  let exiting = false;
  const quit = () => {
    if (exiting) return;
    exiting = true;
    restore();
    stopped = true;
    process.stdin.pause();
  };

  const onKey = (data: Buffer) => {
    const k = data.toString("utf8");
    if (k === "q" || k === "Q" || k === "\x1b" || k === "\x03") quit();
    else if (k === "r" || k === "R") void feed.resync().catch(() => {});
  };
  process.stdin.on("data", onKey);
  const onResize = () => {
    painted = "";
    paint();
  };
  out.on("resize", onResize);
  const onSignal = () => {
    quit();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  paint();
  try {
    while (!stopped) {
      await new Promise((r) => setTimeout(r, tickMs));
      if (stopped) continue;
      paint(); // cheap local re-render keeps countdowns ticking and shows new events
    }
  } finally {
    restore();
    process.stdin.removeListener("data", onKey);
    out.removeListener("resize", onResize);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
