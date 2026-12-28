import "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { phaseLabel } from "../dashboard/view.js";

/** The web page and the desktop pane of the Hermes plugin, rendered without React over the same data. */

const pluginDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "hermes");
const read = (rel: string) => readFileSync(join(pluginDir, rel), "utf8");

interface Element {
  type: any;
  props: Record<string, any>;
}

const childrenOf = (el: Element): any[] => [el.props.children ?? []].flat(Infinity);
const createElement = (type: any, props: any, ...children: any[]): Element => ({ type, props: { ...props, children } });

/** The host elements under `node`, its components called. */
function* elements(node: any): Generator<Element> {
  if (Array.isArray(node)) for (const child of node) yield* elements(child);
  else if (typeof node === "object" && node !== null) {
    if (typeof node.type === "function") return yield* elements(node.type(node.props));
    yield node;
    for (const child of childrenOf(node)) yield* elements(child);
  }
}

function text(node: any): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node !== "object") return String(node);
  if (Array.isArray(node)) return node.filter((child) => child !== null && child !== undefined).map(text).join(" ");
  return text(typeof node.type === "function" ? node.type(node.props) : childrenOf(node));
}

const find = (tree: any, match: (props: Record<string, any>) => boolean): Element => {
  const found = [...elements(tree)].find((el) => match(el.props));
  assert.ok(found, "element not found");
  return found;
};
const withClass = (tree: any, name: string) => [...elements(tree)].filter((el) => String(el.props.className ?? "").split(" ").includes(name));

/** The web page, with the answers of its routes by path; `poll` runs one interval of its polling. */
function webPage(answer: (url: string) => any) {
  const state: any[] = [];
  const timers: (() => void)[] = [];
  const effects: (() => void)[] = [];
  let at = 0;
  let Page!: () => Element;
  const slot = (initial: unknown) => {
    const i = at++;
    if (!(i in state)) state[i] = initial;
    return i;
  };
  const window = {
    __HERMES_PLUGIN_SDK__: {
      React: { createElement },
      fetchJSON: async (url: string) => {
        const value = answer(url.replace("/api/plugins/load-lock", ""));
        if (value instanceof Error) throw value;
        return value;
      },
      hooks: {
        useState: (initial: unknown) => {
          const i = slot(initial);
          return [state[i], (next: any) => void (state[i] = typeof next === "function" ? next(state[i]) : next)];
        },
        useRef: (initial: unknown) => state[slot({ current: initial })],
        useCallback: (f: unknown) => state[slot(f)],
        useEffect: (f: () => void) => void effects.push(f),
      },
    },
    __HERMES_PLUGINS__: { register: (_id: string, page: () => Element) => void (Page = page) },
    setInterval: (f: () => void) => timers.push(f),
    clearInterval: () => {},
  };
  runInContext(read("dashboard/dist/index.js"), createContext({ window, document: { hidden: false, addEventListener() {}, removeEventListener() {} } }));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const render = () => {
    at = 0;
    return Page();
  };
  return {
    async open() {
      render();
      for (const effect of effects.splice(0)) effect();
      await settle();
      return render();
    },
    async poll() {
      timers[0]();
      await settle();
      return render();
    },
  };
}

let loads = 0;

/** What the desktop plugin contributes, by id, once its backend has answered `snap` (undefined: not yet) after what `query` still holds. */
async function desktop(snap: any, events: any[] = [], query: Record<string, any> = {}): Promise<Record<string, any>> {
  const stubs = `
    const PALETTE_AREA = "palette", PANES_AREA = "panes", STATUSBAR_AREAS = { right: "right" };
    const host = {}, icons = {}, queryClient = {}, StatusDot = "status-dot", Tip = "tip";
    const { useQuery, useEffect, useState, jsx, jsxs } = globalThis.__hermesDesktop;
  `;
  let fetched: Promise<any> | undefined;
  const jsx = (type: any, props: any): Element => ({ type, props });
  (globalThis as any).__hermesDesktop = {
    jsx,
    jsxs: jsx,
    useEffect() {},
    useState: (initial: any) => [typeof initial === "function" ? initial() : initial, () => {}],
    useQuery: ({ queryKey, queryFn }: { queryKey: string[]; queryFn: () => Promise<any> }) => {
      if (queryKey[1] === "events") return { data: { ok: true, events } };
      if (queryKey[1] !== "snapshot") return {};
      fetched ??= queryFn();
      return query;
    },
  };
  const source = stubs + read("desktop/plugin.js").replace(/^import [\s\S]*? from .*$/gm, "");
  // A module is evaluated once per URL.
  const plugin = (await import("data:text/javascript," + encodeURIComponent(`${source}\n// ${++loads}`))).default;
  const contributed: Record<string, any> = {};
  (globalThis as any).document = { createElement: () => ({}), head: { append() {} } };
  try {
    const rest = async () => {
      if (snap instanceof Error) throw snap;
      return snap ?? new Promise(() => {});
    };
    plugin.register({ rest, onDispose() {}, registerMany: (list: any[]) => list.forEach((c) => (contributed[c.id] = c)) });
  } finally {
    delete (globalThis as any).document;
  }
  text(contributed.pane.render());
  const settled = fetched!.then(
    (data) => (query = { data, dataUpdatedAt: 1 }),
    (error) => (query = { ...query, isError: true, error }),
  );
  if (snap !== undefined) await settled;
  return contributed;
}

const entry = (requestId: string, more = {}) => ({ requestId, agentId: `hermes:${requestId}-0123456789abcdef`, agentLabel: `label ${requestId}`, reason: `reason ${requestId}`, since: Date.now(), ...more });
const poolOf = (more = {}) => ({ pool: "heavy", capacity: 3, used: 3, holders: [], offers: [], queue: [], paused: [], ...more });
const snapshot = (more = {}) => ({ ok: true, pools: [poolOf(more)], daemon: {} });

/** Both surfaces over one snapshot and one list of events. */
async function surfaces(snap: any, events: any[] = []): Promise<[string, any][]> {
  const page = webPage((url) => (url === "/snapshot" ? snap : url === "/machine" ? { ok: false } : { ok: true, events, latest_event_id: events.at(-1)?.id ?? 0 }));
  return [
    ["web", await page.open()],
    ["desktop", (await desktop(snap, events)).pane.render()],
  ];
}

test("hermes dashboards: each phase of a permit is said in the words of load-lock dashboard (#21)", async () => {
  const phases = ["claimed", "running_tracked", "running_untracked"] as const;
  for (const [name, tree] of await surfaces(snapshot({ holders: phases.map((phase) => entry(phase, { phase })) }))) {
    for (const phase of phases) assert.ok(text(tree).includes(`reason ${phase} ${phaseLabel(phase)}`), `${name}: ${text(tree)}`);
  }
});

test("hermes dashboards: a paused request is said to need a rejoin (#21)", async () => {
  for (const [name, tree] of await surfaces(snapshot({ queue: [entry("q", { position: 1 })], paused: [entry("p")] }))) {
    assert.match(text(tree), /#1 label q/, name);
    assert.match(text(tree), /label p reason p paused, rejoin required/, name);
    assert.doesNotMatch(text(tree), /#\?/, name);
  }
});

test("hermes dashboards: a request says its weight above 1 (#40)", async () => {
  const all = (weight: number) => snapshot({ holders: [entry("h", { weight })], offers: [entry("o", { weight })], queue: [entry("q", { weight, position: 1 })], paused: [entry("p", { weight })] });
  for (const [name, tree] of await surfaces(all(2))) {
    for (const id of ["h", "o", "q", "p"]) assert.ok(text(tree).includes(`reason ${id} weight 2`), `${name}: ${text(tree)}`);
  }
  for (const [name, tree] of await surfaces(all(1))) assert.doesNotMatch(text(tree), /weight/, name);
});

test("hermes dashboards: a job that gives way is shown, and its events have their tone (#196)", async () => {
  const lowered = { how: "nice", since: 1 };
  const events = ["lowered", "priority_restored"].map((type, i) => ({ id: i + 1, type, at: Date.now(), entry: entry("e") }));
  const snap = snapshot({ holders: [entry("now", { lowered }), entry("before", { lowered: { ...lowered, until: 2 } })] });
  for (const [name, tree] of await surfaces(snap, events)) {
    const prefix = name === "web" ? "ll" : "hermes-ll";
    assert.deepEqual(withClass(tree, `${prefix}-badge`).map(text).filter((said) => said.includes("priority lowered")), ["priority lowered"], name);
    assert.ok(text(tree).includes("reason now priority lowered"), name);
    for (const [type, tone] of [["lowered", "warn"], ["priority_restored", "info"]]) {
      assert.ok([...elements(tree)].some((el) => text(el).trim().replace(" ", "_") === type && String(el.props.className).includes(`${prefix}-tone-${tone}`)), `${name}: ${type}`);
    }
  }
});

test("hermes dashboards: a full pool is normal, one over its capacity is not (#21)", async () => {
  for (const [used, tone, words] of [[0, "muted", "0 of 3 in use"], [3, "good", "3 of 3 in use"], [4, "bad", "4 of 3 in use · over by 1"]] as const) {
    const snap = snapshot({ used });
    for (const [name, tree] of await surfaces(snap)) {
      const prefix = name === "web" ? "ll" : "hermes-ll";
      const bar = find(tree, (p) => p.role === "progressbar");
      assert.deepEqual([bar.props["aria-valuenow"], bar.props["aria-valuemin"], bar.props["aria-valuemax"], bar.props["aria-valuetext"]], [Math.min(used, 3), 0, 3, words], name);
      const badge = [...elements(tree)].find((el) => String(el.props.className).startsWith(`${prefix}-badge`) && text(el).includes("in use"));
      assert.equal(badge?.props.className, `${prefix}-badge ${prefix}-tone-${tone}`, name);
      const [fill] = withClass(tree, `${prefix}-bar-fill`);
      assert.equal(name === "web" ? fill.props.className : fill.props["data-tone"], name === "web" ? `ll-bar-fill ll-fill-${tone}` : tone, name);
    }
    const chip = (await desktop(snap)).chip.render();
    assert.equal(find(chip, (p) => p.tone !== undefined).props.tone, tone);
  }
});

test("hermes dashboards: a pool in the auto mode is never over its capacity, unless the capacity decides (#195)", async () => {
  const pool = { mode: "auto", capacity: 1, used: 2, holders: [entry("a"), entry("b")] };
  for (const [more, tone, words] of [[{}, "good", "2 at once, auto mode"], [{ unmeasured: "why" }, "bad", "2 of 1 in use · over by 1"]] as const) {
    const snap = snapshot({ ...pool, ...more });
    for (const [name, tree] of await surfaces(snap)) assert.equal(find(tree, (p) => p.role === "progressbar").props["aria-valuetext"], words, name);
    assert.equal(find((await desktop(snap)).chip.render(), (p) => p.tone !== undefined).props.tone, tone);
  }
});

test("hermes dashboards: the bar of a pool is filled as it is used (#21)", async () => {
  for (const [used, capacity, width] of [[0, 4, "0%"], [1, 4, "25%"], [4, 4, "100%"], [5, 4, "100%"], [0, 0, "0%"], [1, 0, "100%"]] as const) {
    for (const [name, tree] of await surfaces(snapshot({ used, capacity }))) {
      const [fill] = withClass(tree, name === "web" ? "ll-bar-fill" : "hermes-ll-bar-fill");
      assert.equal(fill.props.style.width, width, `${name}: ${used} of ${capacity}`);
    }
  }
});

test("hermes dashboards: the feed names agents as the pools do (#21)", async () => {
  const events = [
    { id: 1, ts: 1, type: "config_changed", targetAgent: "*", detail: "capacity" },
    { id: 2, ts: 2, type: "queued", targetAgent: "hermes:a-0123456789abcdef", entry: entry("a") },
  ];
  for (const [name, tree] of await surfaces(snapshot(), events)) {
    const agents = withClass(tree, name === "web" ? "ll-evt-agent" : "hermes-ll-evt-agent").map(text);
    assert.deepEqual(agents, ["label a", "daemon"], name);
  }
});

test("hermes dashboards: an error is shown whole, without advice it does not call for (#21)", async () => {
  const error = "load-lock: cannot start the load-lock daemon, its state dir is not usable";
  for (const [name, tree] of await surfaces({ ok: false, error })) {
    assert.equal(text(find(tree, (p) => p.role === "alert")), error, name);
  }
  const chip = (await desktop({ ok: false, error })).chip.render();
  assert.equal(text(chip).trim(), "LL offline");
  assert.match(find(chip, (p) => p["aria-label"]).props["aria-label"], /state dir is not usable/);
  assert.equal(text((await desktop(undefined)).chip.render()).trim(), "LL …");

  const kept = await desktop({ ok: false, error }, [], { data: snapshot({ holders: [entry("h")] }), dataUpdatedAt: 5 });
  assert.match(text(kept.pane.render()), /offline .* 3 \/ 3 in use .* label h/, "the last known state stays");
  const unanswered = await desktop(new Error("502"));
  assert.equal(text(unanswered.chip.render()).trim(), "LL offline");
  assert.match(text(find(unanswered.pane.render(), (p) => p.role === "alert")), /backend did not answer: 502/);
});

test("hermes dashboards: the live toggle says whether it is on (#21)", async () => {
  const [[, tree]] = await surfaces(snapshot());
  const toggle = find(tree, (p) => p["aria-pressed"] !== undefined);
  assert.deepEqual([toggle.props["aria-pressed"], toggle.props["aria-label"]], [true, "Live updates"]);
});

for (const [daemon, epochs] of [["daemons with an epoch", [7, 8]], ["daemons without one", [undefined, undefined]]] as const) {
  test(`hermes dashboard: the feed carries on after a restart, ${daemon} (#21)`, async () => {
    let epoch: number | undefined = epochs[0];
    let last = 300;
    const asked: string[] = [];
    const page = webPage((url) => {
      if (!url.startsWith("/events")) return { ok: false };
      asked.push(url);
      const since = Number(new URLSearchParams(url.split("?")[1]).get("since"));
      const events = Array.from({ length: last }, (_, i) => ({ id: i + 1, ts: 1, type: "queued", detail: `${last} of ${i + 1}` }));
      return { ok: true, events: events.filter((ev) => ev.id > since).slice(-60), latest_event_id: last, epoch };
    });
    const shown = (tree: any) => withClass(tree, "ll-evt-text").map(text);

    assert.equal(shown(await page.open())[0], "300 of 300");
    [epoch, last] = [epochs[1], 2];
    assert.deepEqual(shown(await page.poll()), ["2 of 2", "2 of 1"]);
    last = 3;
    assert.equal(shown(await page.poll()).length, 3);
    assert.deepEqual(asked.map((url) => url.match(/since=(\d+)/)![1]), ["0", "300", "0", "2"]);
  });
}
