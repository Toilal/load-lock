/**
 * CLI dispatch tests (issue #22): `dashboard` as the primary name of the
 * live dashboard (with `top` as its alias) and the `help`
 * command (bare `load-lock`, `--help`, `-h`, `help`, `help <command>`),
 * plus the unknown-command pointer to `load-lock help`.
 *
 * The help paths never connect to the daemon; the dashboard paths run the
 * real CLI against a real daemon (piped stdout, so `--once` behavior is
 * exercised both explicitly and via the non-TTY auto-once fallback).
 */
import { type CleanupScope, cliMainPath, daemonEnv, type DaemonHandle, daemonsIn, onCleanup, runCli, startDaemon, tempDir, until } from "./testutil.js";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { COMMAND_GROUPS, parseArgs } from "../cli/args.js";
import { DAEMON_PROTOCOL_VERSION } from "../shared/protocol.js";
import { packageVersion } from "../shared/version.js";

let d: DaemonHandle;

before(async () => {
  d = await startDaemon();
});

after(async () => {
  await d.stop();
});

// ------------------------------------------------------------------ help

test("load-lock help prints a grouped one-screen usage", async () => {
  const r = await runCli(d, ["help"]);
  assert.equal(r.code, 0);
  for (const group of ["permit operations:", "waiting & running:", "read-only:", "configuration:", "learnt jobs:", "service & diagnostics:", "setup & docs:"]) {
    assert.ok(r.stdout.includes(group), `group "${group}" present`);
  }
  // Every command has its line, with its aliases and what it does.
  const [commands = "", exitCodes = ""] = r.stdout.split("exit codes:\n");
  const described = [...commands.matchAll(/^  (\S+)(?: \((.+?)\))? +\S/gm)].map(([, name, alias]) => (alias ? `${name} (${alias})` : name));
  assert.deepEqual(described, [
    "acquire", "claim", "release", "cancel", "decline", "rejoin", "mark-started", "mark-stopping", "attach-pid", "heartbeat",
    "wait", "run",
    "status", "pending", "stats", "explain", "events", "inspect (machine)", "config (get-config)", "dashboard (top)", "version",
    "configure",
    "forget",
    "service", "update", "doctor", "recover",
    "install", "uninstall", "setup", "hook", "mcp", "agent-guide", "help",
  ]);
  assert.deepEqual([...exitCodes.matchAll(/^  (\d+) +\S/gm)].map(([, code]) => code), ["0", "1", "64", "65", "68", "69", "70"]);
});

test("bare load-lock and --help/-h print the same usage as help", async () => {
  const help = await runCli(d, ["help"]);
  const bare = await runCli(d, []);
  const longFlag = await runCli(d, ["--help"]);
  const shortFlag = await runCli(d, ["-h"]);
  for (const r of [help, bare, longFlag, shortFlag]) assert.equal(r.code, 0);
  assert.equal(bare.stdout, help.stdout, "bare load-lock matches help");
  assert.equal(longFlag.stdout, help.stdout, "--help matches help");
  assert.equal(shortFlag.stdout, help.stdout, "-h matches help");
});

test("load-lock help <command> prints one line; unknown topic fails", async () => {
  const r = await runCli(d, ["help", "dashboard"]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes("load-lock dashboard"), "primary name shown");
  assert.ok(r.stdout.includes("--once"), "one-liner mentions --once");

  const alias = await runCli(d, ["help", "top"]);
  assert.equal(alias.code, 0);
  assert.equal(alias.stdout, r.stdout, "alias resolves to the same command");

  assert.match((await runCli(d, ["help", "setup"])).stdout, /\[--yes\] \[--json\]/);

  const bad = await runCli(d, ["help", "frobnicate"]);
  assert.equal(bad.code, 64);
  assert.ok(bad.stderr.includes("load-lock help"), "points back to help");
});

test("unknown command points at load-lock help", async () => {
  const r = await runCli(d, ["frobnicate"]);
  assert.equal(r.code, 64);
  assert.ok(r.stderr.includes('unknown command "frobnicate"'), "names the bad command");
  assert.ok(r.stderr.includes("load-lock help"), "points to help");
});

test("flags without a command still default to status (not help)", async () => {
  // Regression guard: only a *bare* invocation prints usage; `--json` alone
  // keeps the historical status default.
  const r = await runCli(d, ["--json"]);
  assert.equal(r.code, 0);
  const parsed = JSON.parse(r.stdout);
  assert.ok(Array.isArray(parsed.pools), "status JSON");
});

// -------------------------------------------------------------- dashboard

test("load-lock dashboard --once renders one frame and exits clean", async () => {
  const r = await runCli(d, ["dashboard", "--once"]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes("load-lock dashboard"), "banner present");
  assert.ok(r.stdout.includes("POOL heavy"), "pool line present");
  assert.doesNotMatch(r.stdout, /q quit|r resync/, "no key hints");
});

test("load-lock dashboard auto-once when stdout is not a TTY", async () => {
  // Piped stdout must not enter the alt-screen live loop.
  const r = await runCli(d, ["dashboard"]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes("load-lock dashboard"), "frame rendered");
  assert.ok(!r.stdout.includes("\x1b[?1049h"), "no alt-screen escape in a pipe");
  assert.doesNotMatch(r.stdout, /q quit|r resync/, "no key hints");
});

test("top stays a working compat alias for dashboard", async () => {
  const alias = await runCli(d, ["top", "--once"]);
  const primary = await runCli(d, ["dashboard", "--once"]);
  assert.equal(alias.code, 0);
  assert.equal(primary.code, 0);
  // "synced N ago" and daemon uptime tick between runs; normalize before comparing.
  // The MACHINE block is live host telemetry — load averages, available memory
  // and the used-percentage in the pressure note move (and round across
  // boundaries) between the two back-to-back runs — so collapse it wholesale;
  // the alias check is that everything *else* renders identically.
  const norm = (s: string) =>
    s
      .replace(/synced \S+ ago/g, "synced N ago")
      .replace(/uptime \S+/g, "uptime N")
      .replace(/^MACHINE.*\n\s*pressure:.*\n/m, "MACHINE <live telemetry>\n");
  assert.equal(norm(alias.stdout), norm(primary.stdout), "identical rendering");
});

// ---------------------------------------------------------------- events

test("events: prints the epoch, and --epoch tells which daemon --since comes from", async () => {
  const events = async (...args: string[]) => {
    const r = await runCli(d, ["events", ...args]);
    assert.equal(r.code, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const all = await events();
  assert.equal(typeof all.epoch, "number");
  const since = ["--since", String(all.latestEventId)];
  assert.deepEqual((await events(...since)).events, []);
  assert.deepEqual((await events(...since, "--epoch", String(all.epoch))).events, []);
  assert.deepEqual((await events(...since, "--epoch", String(all.epoch - 1))).events, all.events);
  for (const bad of [["--epoch"], ["--epoch="], ["--epoch", "x"]]) {
    const r = await runCli(d, ["events", ...since, ...bad]);
    assert.equal(r.code, 64, bad.join(" "));
    assert.match(r.stderr, /--epoch (must be a number|needs a value)/);
  }
});

// ------------------------------------------------------------- arguments

/** Prints the arguments it receives, as JSON. */
const PRINT_ARGS = [process.execPath, "-p", "JSON.stringify(process.argv.slice(1))"];

test("run executes the command as typed, with or without --", async () => {
  const hello = await runCli(d, ["run", "echo", "hello"]);
  assert.equal(hello.code, 0, hello.stderr);
  assert.equal(hello.stdout.trim(), "hello");

  const cases: [string[], string[]][] = [
    [["run", ...PRINT_ARGS, "test", "--watch", "-h", "--reason", "x"], ["test", "--watch", "-h", "--reason", "x"]],
    [["run", "--reason", "tests", ...PRINT_ARGS, "test", "--", "--watch"], ["test", "--", "--watch"]],
    [["run", "--reason", "tests", "--", ...PRINT_ARGS, "test", "--help"], ["test", "--help"]],
  ];
  for (const [args, received] of cases) {
    const r = await runCli(d, args);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), received);
  }

  const none = await runCli(d, ["run", "--reason", "tests"]);
  assert.equal(none.code, 64);
  assert.match(none.stderr, /run: missing command/);
});

test("-h and --help after any command print its help and do not run it", async () => {
  for (const { names } of COMMAND_GROUPS.flatMap((g) => g.items)) {
    const help = (await runCli(d, ["help", names[0]])).stdout;
    assert.ok(help.startsWith(`load-lock ${names[0]} — `), help);
    for (const name of names) {
      const r = await runCli(d, [name, "-h"]);
      assert.equal(r.code, 0, `${name}: ${r.stderr}`);
      assert.equal(r.stdout, help, name);
    }
  }
  for (const args of [
    ["service", "stop", "-h"],
    ["service", "stop", "--timeout", "-h"],
    ["service", "stop", "--timeot", "5", "--help"],
    ["recover", "force-release", "--id", "x", "-h"],
    ["run", "--reason", "x", "-h", "--", "echo", "hello"],
    ["-h", "update"],
  ]) {
    const r = await runCli(d, args);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stdout, /^load-lock (service|recover|run|update) — .*\n$/, args.join(" "));
  }
  const unknown = await runCli(d, ["aquire", "-h"]);
  assert.equal(unknown.code, 64);
  assert.match(unknown.stderr, /unknown command "aquire"/);
  const { pid } = JSON.parse((await runCli(d, ["service", "status", "--json"])).stdout);
  assert.equal(pid, d.child.pid, "the daemon still runs");
});

test("an unknown or malformed flag exits 64 naming it, and nothing is done", async () => {
  const config = async () => JSON.parse((await runCli(d, ["config"])).stdout);
  const before = await config();
  const cases: [string[], RegExp][] = [
    [["acquire", "--op-key", "k", "--reason", "r", "--wait", "5000"], /acquire: unknown flag --wait — did you mean --wait-ms\?/],
    [["acquire", "--opkey", "k", "--reason", "r"], /unknown flag --opkey — did you mean --op-key\?/],
    [["acquire", "--op-key=k", "--reason=r", "--wait-ms", "soon"], /--wait-ms must be a number, got "soon"/],
    [["acquire", "--op-key", "k", "--reason", "--json"], /--reason needs a value/],
    [["update", "--chek"], /update: unknown flag --chek — did you mean --check\?/],
    [["update", "--wait-ms", "5"], /update: unknown flag --wait-ms \(it takes .*--check\)/],
    [["update", "-x"], /unknown flag -x/],
    [["run", "--raison", "x", "--", "echo", "hello"], /run: unknown flag --raison — did you mean --reason\?/],
    [["run", "--permit", "--", "echo", "hello"], /--permit needs a value/],
    [["run", "--permit", "", "--", "echo", "hello"], /run: --permit is empty/],
    [["cancel", "--id", "req_x", "--ended-session", " "], /cancel: --ended-session is empty/],
    [["wait", "--id", "x", "--timeout", "10s"], /wait: --timeout must be a number, got "10s"/],
    [["wait", "--id", "x", "--timeout", "Infinity"], /--timeout must be a number/],
    [["configure", "--reason", "r", "--capacity"], /configure: --capacity needs a value/],
    [["configure", "--reason", "r", "--capacity", ""], /--capacity must be a number, got ""/],
    [["configure", "--reason", "r", "--capacity", "3", "--constructor", "1"], /unknown flag --constructor/],
    [["events", "--since", "x"], /--since must be a number/],
    [["dashboard", "--once=no"], /--once takes no value/],
    [["--chek", "5", "update"], /unknown command "5".*--chek/],
  ];
  for (const [args, message] of cases) {
    const r = await runCli(d, args);
    assert.equal(r.code, 64, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, message);
    assert.equal(r.stdout, "");
  }
  assert.deepEqual(await config(), before);
  const { pools } = JSON.parse((await runCli(d, ["status", "--json"])).stdout);
  assert.deepEqual(pools.map((p: any) => [p.used, p.queue.length]), [[0, 0]]);
});

test("a boolean flag does not take the next word as its value", async () => {
  for (const [command, flag] of [["dashboard", "once"], ["install", "legacy"], ["acquire", "no-queue"]] as const) {
    const parsed = parseArgs([command, `--${flag}`, "foo"]);
    assert.deepEqual([parsed.values[flag], parsed.rest, parsed.error], [true, ["foo"], `${command}: unexpected word "foo"`]);
  }
  const r = await runCli(d, ["dashboard", "--once", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes("POOL heavy"));
});

test("a word that a command does not expect exits 64 naming it, and nothing is done", async () => {
  const words: Record<string, string[]> = { service: ["stop"], recover: ["list"], help: ["update"], explain: ["npm test"], forget: ["npm test"] };
  for (const command of COMMAND_GROUPS.flatMap((g) => g.items)) {
    if (command.runs || command.lenient) continue;
    for (const name of command.names) {
      const expected = words[name] ?? [];
      assert.equal(parseArgs([name, ...expected]).error, undefined, name);
      const args = [name, ...expected, "foo"];
      assert.ok(parseArgs(args).error, `${name} would run`);
      const r = await runCli(d, args);
      assert.deepEqual([r.code, r.stdout, r.stderr], [64, "", `load-lock: ${command.names[0]}: unexpected word "foo"${expected.map((word) => ` after "${word}"`).join("")}\n`], name);
    }
  }
  assert.match(parseArgs(["setup", "--yes", "true"]).error ?? "", /setup: unexpected word "true"/);
  assert.match(parseArgs(["service", "stop", "--", "foo"]).error ?? "", /service: unexpected word "foo"/);
  assert.equal(parseArgs(["service", "daemon", "stop"]).error, 'service: unexpected word "stop" after "daemon"');
  assert.match(parseArgs(["acquire", "--opkey", "k"]).error ?? "", /acquire: unknown flag --opkey/);
  for (const name of ["service", "recover"]) {
    const r = await runCli(d, [name, "foo"]);
    assert.deepEqual([r.code, r.stdout], [64, ""], name);
    assert.match(r.stderr, new RegExp(`${name}: unknown subcommand "foo"`));
  }
  const { pid } = JSON.parse((await runCli(d, ["service", "status", "--json"])).stdout);
  assert.equal(pid, d.child.pid, "the daemon still runs");
});

test("flags may come before the command", () => {
  const parsed = parseArgs(["--json", "--reason", "r", "run", "npm", "test"]);
  assert.deepEqual(parsed, { name: "run", rest: ["npm", "test"], values: { json: true, reason: "r" }, help: false });
});

test("a hook is never refused for its flags nor its words", async () => {
  for (const args of [
    ["--later-flag", "no-harness", "no-event", "--timeout"],
    ["claude-code", "no-event", "later-word"],
    ["claude-code", "stop", "later-word"],
  ]) {
    const r = await runCli(d, ["hook", ...args], "{}");
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
  }
});

test("configure: --create makes a pool, --remove takes it away, and a mistyped name does neither", async (t) => {
  const own = await startDaemon(t);
  const configure = (...flags: string[]) => runCli(own, ["configure", "--reason", "r", ...flags]);
  const pools = async () => JSON.parse((await runCli(own, ["config"])).stdout).config.pools;

  const typo = await configure("--pool", "hevy", "--capacity", "2");
  assert.notEqual(typo.code, 0);
  assert.match(typo.stderr, /unknown pool "hevy"; the pools are: heavy.*--create/);
  assert.deepEqual(await pools(), { heavy: { capacity: 1 } });

  assert.equal((await configure("--pool", "gpu", "--capacity", "2", "--create")).code, 0);
  assert.deepEqual(await pools(), { heavy: { capacity: 1 }, gpu: { capacity: 2 } });
  assert.match((await runCli(own, ["inspect"])).stdout, /Lock capacity per pool, each a budget of its own: heavy 1, gpu 2\./);

  for (const [flags, message] of [
    [["--remove"], /--remove needs the --pool/],
    [["--pool", "gpu", "--remove", "--capacity", "1"], /--remove goes with neither/],
    [["--pool", "gpu", "--create"], /--create needs the --pool to create and its --capacity/],
  ] as const) {
    const refused = await configure(...flags);
    assert.equal(refused.code, 64);
    assert.match(refused.stderr, message);
  }
  assert.equal((await configure("--pool", "gpu", "--remove")).code, 0);
  assert.deepEqual(await pools(), { heavy: { capacity: 1 } });
});

test("configure: every flag reaches the config, and a version that has moved on is refused", async (t) => {
  const own = await startDaemon(t);
  const flags = {
    "--capacity": 3,
    "--offer-timeout-ms": 41_000,
    "--max-wait-ms": 42_000,
    "--max-turn-wait-ms": 43_000,
    "--start-timeout-ms": 44_000,
    "--untracked-lease-ms": 65_000,
    "--sample-footprint": "on",
    "--heavy-commands": "remind",
    "--heavy-work-heuristic": "full builds",
  };
  const common = ["configure", "--expected-version", "1", "--reason", "more room"];
  const set = await runCli(own, [...common, "--author", "me", ...Object.entries(flags).flatMap(([flag, value]) => [flag, String(value)])]);
  assert.equal(set.code, 0, set.stderr);
  const { config, history } = JSON.parse((await runCli(own, ["config"])).stdout);
  const { pools, guidance, ...settings } = config;
  assert.deepEqual([pools, guidance], [{ heavy: { capacity: 3 } }, { heavyWorkHeuristic: "full builds" }]);
  assert.deepEqual(settings, { version: 2, offerTimeoutMs: 41_000, maxWaitMs: 42_000, maxTurnWaitMs: 43_000, startTimeoutMs: 44_000, untrackedLeaseMs: 65_000, sampleFootprint: true, lowerPriority: true, heavyCommands: "remind" });
  assert.deepEqual([history.length, history[0].author, history[0].reason], [1, "me", "more room"]);

  for (const [args, code, message] of [
    [[...common, "--capacity", "4"], 65, /config version is 2, not 1/],
    [["configure", "--capacity", "4"], 64, /--reason is required/],
    [["configure", "--reason", "r"], 64, /no changes given/],
    [["configure", "--reason", "r", "--sample-footprint", "yes"], 64, /--sample-footprint is on or off/],
  ] as const) {
    const refused = await runCli(own, [...args]);
    assert.equal(refused.code, code, refused.stderr);
    assert.match(refused.stderr, message);
  }
  assert.deepEqual(JSON.parse((await runCli(own, ["config"])).stdout).config, config);
});

test("recover: lists the held permits, and force-release takes one back", async (t) => {
  const own = await startDaemon(t);
  const recover = (...args: string[]) => runCli(own, ["recover", ...args]);
  assert.equal((await recover()).stdout, "load-lock: no held permits\n");
  const { entry } = JSON.parse((await runCli(own, ["acquire", "--op-key", "k", "--reason", "forgotten build", "--agent", "a"])).stdout);
  for (const sub of ["list", "orphans"]) {
    const { stdout } = await recover(sub);
    assert.ok(stdout.includes(`${entry.requestId} [claimed] a — forgotten build\n    claimed `), stdout);
  }
  assert.deepEqual(JSON.parse((await recover("list", "--json")).stdout).holders.map((h: any) => h.entry.requestId), [entry.requestId]);

  for (const [args, code, message] of [
    [["force-release"], 64, /--id required/],
    [["force-release", "--id", "req_none"], 65, /unknown request id/],
    [["frobnicate"], 64, /unknown subcommand "frobnicate"/],
  ] as const) {
    const refused = await recover(...args);
    assert.equal(refused.code, code, refused.stderr);
    assert.match(refused.stderr, message);
  }
  const forced = await recover("force-release", "--id", entry.requestId);
  assert.equal(forced.code, 0, forced.stderr);
  assert.ok(forced.stdout.startsWith(`load-lock: force-releasing\n  ${entry.requestId} [claimed] a — forgotten build\n`), forced.stdout);
  assert.ok(forced.stdout.endsWith(`load-lock: force-released ${entry.requestId}\n`), forced.stdout);
  assert.equal((await recover()).stdout, "load-lock: no held permits\n");
});

test("status says which queued request the capacity no longer lets in", async (t) => {
  const own = await startDaemon(t);
  const c = own.client();
  await c.request("configure", { expectedVersion: 1, changes: { pools: { heavy: { capacity: 2 } } }, reason: "r", author: "t" });
  await c.request("acquire", { agentId: "A", opKey: "k", reason: "holding" });
  await c.request("acquire", { agentId: "B", opKey: "k", reason: "big", weight: 2 });
  await c.request("acquire", { agentId: "C", opKey: "k", reason: "small" });
  await c.request("configure", { expectedVersion: 2, changes: { pools: { heavy: { capacity: 1 } } }, reason: "r", author: "t" });
  c.close();
  const { stdout } = await runCli(own, ["status"]);
  assert.match(stdout, /queued #1: .*big.*\(weight 2: not admitted before the capacity is raised\) \[req_\w+\]\n  queued #2: .*small[^(\n]*(\n|$)/);
});

const setCapacity = async (own: DaemonHandle, capacity: number) => {
  const set = await runCli(own, ["configure", "--capacity", String(capacity), "--reason", "r"]);
  assert.equal(set.code, 0, set.stderr);
};

test("acquire --weight: a request takes its share of the capacity, 1 by default (#40)", async (t) => {
  const own = await startDaemon(t);
  await setCapacity(own, 4);
  const acquire = async (key: string, ...more: string[]) => {
    const { code, stdout, stderr } = await runCli(own, ["acquire", "--agent", key, "--op-key", key, "--reason", key, ...more]);
    return { code, stderr, ...(stdout ? JSON.parse(stdout) : {}) };
  };
  const shown = ({ code, state, entry }: any) => [code, state, entry?.weight];
  assert.deepEqual(shown(await acquire("a", "--weight", "2")), [0, "granted", 2]);
  assert.deepEqual(shown(await acquire("b", "--weight", "2")), [0, "granted", 2]);
  assert.deepEqual(shown(await acquire("c", "--weight", "2")), [68, "queued", 2]);
  assert.deepEqual(shown(await acquire("d")), [68, "queued", 1]);
  assert.deepEqual(shown(await acquire("c", "--weight", "3")), [68, "queued", 2], "a request that exists keeps its weight");

  const refused = await acquire("e", "--weight", "5");
  assert.deepEqual([refused.code, refused.state], [65, undefined]);
  assert.match(refused.stderr, /pool "heavy" has a capacity of 4; ask for a weight of 4 at most/);
  for (const bad of ["0", "1.5"]) assert.equal((await acquire("e", "--weight", bad)).code, 65, bad);

  const { stdout } = await runCli(own, ["status"]);
  assert.match(stdout, /4\/4 in use/);
  assert.match(stdout, /held: a — a \(\d+s\) \(weight 2\)/);
  assert.match(stdout, /queued #1: c — c \(weight 2\) \[/);
  assert.match(stdout, /queued #2: d — d \[/);
});

test("run --weight: the permit it asks for has that weight, one it is given has its own (#40)", async (t) => {
  const own = await startDaemon(t);
  await setCapacity(own, 2);
  const run = (...args: string[]) => runCli(own, ["run", ...args, "--", process.execPath, cliMainPath, "status"]);
  const heavy = await run("--weight", "2");
  assert.equal(heavy.code, 0, heavy.stderr);
  assert.match(heavy.stdout, /2\/2 in use[^]*\(weight 2\)/);
  const tooHeavy = await run("--weight", "3");
  assert.equal(tooHeavy.code, 65);
  assert.match(tooHeavy.stderr, /has a capacity of 2/);

  const { entry } = JSON.parse((await runCli(own, ["acquire", "--op-key", "k", "--reason", "r", "--agent", "a"])).stdout);
  const given = await run("--permit", entry.permitToken, "--weight", "2");
  assert.deepEqual([given.code, given.stdout], [64, ""]);
  assert.match(given.stderr, /--permit has its weight already/);
  const fromEnv = await runCli({ env: { ...own.env, LOAD_LOCK_PERMIT: entry.permitToken } }, ["run", "--weight", "2", "--", "true"]);
  assert.equal(fromEnv.code, 64);
  assert.match(fromEnv.stderr, /LOAD_LOCK_PERMIT has its weight already/);

  const kept = await run("--op-key", "k", "--agent", "a", "--weight", "2");
  assert.equal(kept.code, 0, kept.stderr);
  assert.match(kept.stderr, /keeps its weight of 1, --weight 2 does not change it/);
  assert.match(kept.stdout, /1\/2 in use/);
});

/** A daemon that gives these answers and nothing else. */
async function fakeDaemon(t: CleanupScope, answers: Record<string, () => unknown>) {
  const env = daemonEnv(tempDir("ll-fake-", t));
  const server = createServer((s) => {
    s.on("error", () => s.destroy());
    createInterface({ input: s }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      s.write(JSON.stringify({ id, ok: true, result: answers[method]() }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(env.LOAD_LOCK_SOCKET, resolve));
  onCleanup(t, () => server.close());
  return { env };
}

test("doctor and service status show a daemon of another protocol version", async (t) => {
  let protocolVersion = DAEMON_PROTOCOL_VERSION;
  const fake = await fakeDaemon(t, {
    hello: () => ({ protocolVersion, pid: 1, configVersion: 1, daemonVersion: packageVersion() }),
    inspect: () => ({ cpu: {}, pressure: {}, loadLock: { pools: {} } }),
    status: () => ({}),
  });
  const shown = async () => [
    JSON.parse((await runCli(fake, ["doctor", "--json"])).stdout).warnings.filter((w: string) => w.includes("protocol")).length,
    /speaks protocol/.test((await runCli(fake, ["service", "status"])).stdout),
  ];
  assert.deepEqual(await shown(), [0, false]);
  protocolVersion++;
  assert.deepEqual(await shown(), [1, true]);
});

test("doctor tells the capacity suggested when the configured one differs, and is not failed by it (#41)", async (t) => {
  let loadLock: { pools: Record<string, { capacity: number; mode?: string }>; suggestedCapacity?: number };
  const fake = await fakeDaemon(t, {
    hello: () => ({ protocolVersion: DAEMON_PROTOCOL_VERSION, pid: 1, configVersion: 1, daemonVersion: packageVersion() }),
    inspect: () => ({ cpu: {}, pressure: {}, loadLock }),
    status: () => ({}),
  });
  const line = async (heavy: number | undefined, suggestedCapacity?: number, mode?: string) => {
    loadLock = { pools: { ...(heavy === undefined ? {} : { heavy: { capacity: heavy, mode } }), gpu: { capacity: 7 } }, suggestedCapacity };
    const { code, stdout } = await runCli(fake, ["doctor"]);
    assert.equal(code, 0);
    return /^capacity +(.*)$/m.exec(stdout)?.[1];
  };
  assert.match((await line(1, 2)) ?? "", /^heavy 1, 2 suggested for the cores and memory that the daemon may use, .*`load-lock configure --capacity 2 --reason /);
  assert.match((await line(4, 2)) ?? "", /^heavy 4, 2 suggested /);
  const report = JSON.parse((await runCli(fake, ["doctor", "--json"])).stdout);
  assert.deepEqual([report.capacity, report.suggestedCapacity], [4, 2]);
  assert.ok(!report.warnings.some((w: string) => w.includes("capacity")), "it is not a problem");
  assert.equal(await line(1, 2, "auto"), undefined, "the capacity does not decide there");
  assert.equal(await line(2, 2), undefined);
  assert.equal(await line(0, 2), undefined, "paused on purpose");
  assert.equal(await line(1), undefined, "a daemon that suggests none");
  assert.equal(await line(undefined, 2), undefined, "no default pool");
});

test("the suggested capacity is never applied: only configure changes the capacity (#41)", async (t) => {
  const d = await startDaemon(t);
  const json = async (...args: string[]) => JSON.parse((await runCli(d, args)).stdout);
  const { suggestedCapacity } = (await json("inspect")).loadLock;
  assert.ok(Number.isInteger(suggestedCapacity) && suggestedCapacity >= 1, String(suggestedCapacity));
  const capacity = suggestedCapacity + 1;
  await json("configure", "--capacity", String(capacity), "--reason", "r");
  const before = (await json("config")).config;
  assert.equal((await json("inspect")).loadLock.pools.heavy.capacity, capacity);
  const { stdout } = await runCli(d, ["doctor"]);
  assert.match(stdout, new RegExp(`^capacity +heavy ${capacity}, ${suggestedCapacity} suggested `, "m"));
  assert.deepEqual((await json("config")).config, before);
});

test("claim, acquire and wait name a permit just obtained the same", async (t) => {
  const d = await startDaemon(t);
  const json = async (...args: string[]) => JSON.parse((await runCli(d, args)).stdout);
  const ask = (agent: string) => json("acquire", "--reason", "test", "--op-key", "k", "--agent", agent);
  const first = await ask("a");
  const second = await ask("b");
  await ask("c");
  await json("release", "--permit", first.entry.permitToken);
  const [offer] = (await json("pending", "--agent", "b")).offers;
  const claimed = await json("claim", "--offer", offer.offerToken, "--agent", "b");
  assert.equal(claimed.entry.requestId, second.entry.requestId);
  await json("release", "--permit", claimed.entry.permitToken);
  const [waiting] = (await json("pending", "--agent", "c")).offers;
  const waited = await json("wait", "--id", waiting.requestId, "--agent", "c");
  assert.deepEqual([first.state, claimed.state, waited.state], ["granted", "granted", "granted"]);
});

// ------------------------------------------------- exit codes and reports (#37)

/** An environment whose daemon is not running. */
const stopped = (t: CleanupScope) => {
  const dir = tempDir("ll-stopped-", t);
  return { dir, env: daemonEnv(dir) };
};

test("a claim, a decline or a rejoin that fails exits with the code the help gives for it", async (t) => {
  const own = await startDaemon(t);
  const c = own.client();
  onCleanup(t, () => c.close());
  await c.request("configure", { expectedVersion: 1, changes: { offerTimeoutMs: 1000 }, reason: "r", author: "t" });
  const held = await c.request("acquire", { agentId: "A", opKey: "k", reason: "r" });
  const { entry } = await c.request("acquire", { agentId: "B", opKey: "k", reason: "r" });
  const id = entry.requestId;
  await c.request("release", { permitToken: held.entry.permitToken });
  const [offer] = (await c.request("pending", { agentId: "B" })).offers;
  await until("the offer expires", async () => (await c.request("pending", { agentId: "B" })).paused.length === 1);

  const help = (await runCli(own, ["help"])).stdout;
  const [, documented] = /^ {2}(\d+) +an offer, a request or a permit that cannot be used as asked: expired/m.exec(help)!;
  assert.equal(documented, "69");
  for (const [args, message] of [
    [["claim", "--offer", offer.offerToken, "--agent", "B"], /claim window elapsed/],
    [["decline", "--offer", offer.offerToken], /claim window elapsed/],
    [["claim", "--offer", "nope"], /unknown offer token/],
    [["rejoin", "--id", id, "--agent", "C"], /belongs to another agent/],
    [["recover", "force-release", "--id", id], /only held permits/],
    [["release", "--permit", "nope"], /./],
  ] as const) {
    const r = await runCli(own, [...args]);
    assert.equal(String(r.code), documented, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, message);
  }
  assert.equal((await runCli(own, ["rejoin", "--id", "nope"])).code, 65, "an unknown id");
});

test("status lists the paused requests with the id that rejoin and cancel take", async (t) => {
  const own = await startDaemon(t);
  const c = own.client();
  onCleanup(t, () => c.close());
  const ids: string[] = [];
  const held = await c.request("acquire", { agentId: "H", opKey: "k", reason: "r" });
  for (const agentId of ["A", "B"]) ids.push((await c.request("acquire", { agentId, opKey: "k", reason: `work of ${agentId}` })).entry.requestId);
  await c.request("release", { permitToken: held.entry.permitToken });
  for (const agentId of ["A", "B"]) await c.request("decline", { offerToken: (await c.request("pending", { agentId })).offers[0].offerToken });

  const { stdout } = await runCli(own, ["status"]);
  assert.deepEqual([...stdout.matchAll(/^ {2}paused: (\w) — work of \w .*\[(req_\w+)\]$/gm)].map((m) => [m[1], m[2]]), [["A", ids[0]], ["B", ids[1]]], stdout);
  assert.equal((await runCli(own, ["rejoin", "--id", ids[0], "--agent", "A"])).code, 0);
});

test("service status says that a stopped daemon is not running, and starts none", async (t) => {
  const { dir, env } = stopped(t);
  for (const noSpawn of ["0", "1"]) {
    const r = await runCli({ env: { ...env, LOAD_LOCK_NO_SPAWN: noSpawn } }, ["service", "status"]);
    assert.equal(r.code, 69, r.stderr);
    assert.match(r.stdout, /^load-lock: daemon not running on .*daemon\.sock/);
    assert.equal(r.stdout.includes("LOAD_LOCK_NO_SPAWN is set"), noSpawn === "1");
  }
  const json = await runCli({ env }, ["service", "status", "--json"]);
  assert.deepEqual([json.code, JSON.parse(json.stdout).running], [69, false]);
  assert.deepEqual(readdirSync(dir), []);

  const elsewhere = await runCli({ env: { ...d.env, LOAD_LOCK_SOCKET: env.LOAD_LOCK_SOCKET } }, ["service", "status"]);
  assert.equal(elsewhere.code, 69);
  assert.ok(elsewhere.stdout.includes(`daemon pid ${d.child.pid} serves ${d.dir} on ${d.sock}`), elsewhere.stdout);
  assert.equal(JSON.parse((await runCli(d, ["service", "status", "--json"])).stdout).running, true);
});

test("doctor says first that the daemon is unreachable, and exits 69", async (t) => {
  const { dir, env } = stopped(t);
  const r = await runCli({ env: { ...env, LOAD_LOCK_NO_SPAWN: "1" } }, ["doctor"]);
  assert.equal(r.code, 69, r.stderr);
  assert.match(r.stdout, /^load-lock doctor: \d+ warning\(s\)\n {2}! the daemon is unreachable: .*LOAD_LOCK_NO_SPAWN is set/);
  assert.ok(r.stdout.includes(join(dir, "daemon.log")), "names the log");

  const ok = await runCli({ env }, ["doctor", "--json"]);
  assert.equal(ok.code, 0, ok.stderr);
  const report = JSON.parse(ok.stdout);
  assert.deepEqual([report.daemonStarted, report.socketExists, existsSync(report.log)], [true, true, true], "the state after the start");
  assert.ok(!("procs" in report));
  const human = await runCli({ env }, ["doctor"]);
  assert.equal(human.code, 0);
  const daemonLine = human.stdout.split("\n").find((line) => line.startsWith("daemon "));
  assert.equal(daemonLine?.replace(/ +/, " "), `daemon pid ${report.hello.pid}, v${packageVersion()}`);
});

test("service start tells a start from a daemon found; stop says how many requests wait", async (t) => {
  const { env } = stopped(t);
  const service = async (sub: string) => (await runCli({ env }, ["service", sub])).stdout;
  assert.match(await service("start"), /daemon started, running on pid/);
  assert.match(await service("start"), /daemon was already running on pid/);
  assert.match(await service("restart"), /\(pid \d+\) stopped\nload-lock: daemon started/, "nothing waits");
  for (const agent of ["A", "B", "C"]) await runCli({ env }, ["acquire", "--op-key", "k", "--reason", "r", "--agent", agent]);
  assert.match(await service("restart"), /stopped; 2 requests were waiting \(2 queued, 0 offered\)/);
  assert.match((await runCli({ env }, ["status"])).stdout, /, 2 queued/, "they are back");
  assert.match(await service("stop"), /2 requests were waiting/);
});

test("recover force-release prints the holder and its job, then releases", async (t) => {
  const own = await startDaemon(t);
  const acquire = async () => JSON.parse((await runCli(own, ["acquire", "--op-key", "k", "--reason", "the build", "--agent", "A"])).stdout).entry.requestId;
  const release = (id: string, ...flags: string[]) => runCli(own, ["recover", "force-release", "--id", id, ...flags]);
  const id = await acquire();
  const { stdout } = await release(id);
  assert.match(stdout, new RegExp(`${id} \\[claimed\\] A — the build\\n.*claimed .*\\nload-lock: force-released ${id}\\n$`));
  const again = await acquire();
  const doc = JSON.parse((await release(again, "--json")).stdout);
  assert.deepEqual([doc.released, doc.holder.entry.reason], [again, "the build"]);
});

test("doctor and service status end with 69 on a daemon that listens without answering", { skip: process.platform === "win32" }, async (t) => {
  const hung = await startDaemon(t);
  hung.child.kill("SIGSTOP");
  const r = await runCli(hung, ["doctor", "--json"], undefined, 30_000);
  assert.equal(r.code, 69, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.deepEqual([report.socketExists, "hello" in report], [true, false]);
  assert.match(report.warnings[0], /^the daemon is unreachable: timeout waiting/);
  const status = await runCli(hung, ["service", "status", "--json"], undefined, 30_000);
  assert.deepEqual([status.code, JSON.parse(status.stdout).running], [69, null], status.stderr);
  assert.match(JSON.parse(status.stdout).reason, /no answer from the daemon on .*: timeout waiting/);
});

test("heartbeat starts no daemon (#79)", async (t) => {
  const { env, dir } = stopped(t);
  const r = await runCli({ env }, ["heartbeat"]);
  assert.equal(r.code, 70, r.stderr);
  assert.match(r.stderr, /daemon is not running/);
  assert.deepEqual(daemonsIn([dir]), []);
});

test("each error of the daemon exits with the code the help gives for it", async (t) => {
  const { env } = stopped(t);
  let code = "";
  const server = createServer((s) => {
    s.on("error", () => s.destroy());
    createInterface({ input: s }).on("line", (line) => s.write(JSON.stringify({ id: JSON.parse(line).id, ok: false, error: { code, message: `it is ${code}` } }) + "\n"));
  });
  await new Promise<void>((resolve) => server.listen(env.LOAD_LOCK_SOCKET, resolve));
  onCleanup(t, () => server.close());
  const expected = {
    invalid: 65, not_found: 65, version_conflict: 65, unknown_method: 65, one_of_a_later_daemon: 65,
    offer_expired: 69, stale_token: 69, wrong_state: 69, denied: 69,
    internal: 70, unavailable: 70,
  };
  for (const [name, exit] of Object.entries(expected)) {
    code = name;
    const r = await runCli({ env }, ["release", "--permit", "p"]);
    assert.deepEqual([r.code, r.stderr], [exit, `load-lock: it is ${name}\n`]);
  }
});
