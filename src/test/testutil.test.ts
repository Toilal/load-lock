/**
 * The test harness itself: runs do not see the ambient environment, and leave
 * neither a process nor a directory behind when a test fails or is killed.
 * Each case runs a throwaway test file in a process of its own.
 */
import { type CleanupScope, daemonsIn, isRunning, runNode, tempDir, testEnv, tmpBase, trackChild, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mainSocketPath, maxSocketPathBytes, sandboxSocketPath } from "../shared/transport.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCES = resolve(HERE, "..", "..", "src", "test");
const moduleUrl = (rel: string) => JSON.stringify(new URL(rel, import.meta.url).href);

const PRELUDE = `
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { writeFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import * as util from ${moduleUrl("./testutil.js")};
import { LLClient } from ${moduleUrl("../shared/client.js")};
import { pathBinCandidates } from ${moduleUrl("../shared/installs.js")};
`;

/**
 * A test body that owns a killed daemon, the one auto-spawned in its place, a
 * sleeper and a CLI run in progress, and has written their pids to `report`.
 */
const busyTest = (report: string) => `
  const d = await util.startDaemon(t);
  const sleeper = util.spawnSleep(120, t);
  await util.terminate(d.child, "SIGKILL");
  const c = new LLClient({ socket: d.sock, stateDir: d.dir });
  await c.connect();
  const spawned = (await c.request("hello", {})).pid;
  await c.request("acquire", { agentId: "A", opKey: "o", reason: "r" });
  const queued = await c.request("acquire", { agentId: "B", opKey: "o", reason: "r" });
  void util.runCli(d, ["wait", "--id", queued.entry.requestId, "--agent", "B", "--timeout", "120000"]);
  writeFileSync(${JSON.stringify(report)}, JSON.stringify([spawned, sleeper.pid]));
`;

/** LL_TEST_TMP of a fixture; its name is short for its sockets to fit in what macOS allows. */
const nestedTmp = (t: CleanupScope) => tempDir("h-", t);

function writeFixture(dir: string, body: string): string {
  const file = join(dir, "fixture.test.mjs");
  writeFileSync(file, PRELUDE + body);
  return file;
}

async function assertNothingLeft(tmp: string, report: string): Promise<void> {
  const pids = JSON.parse(readFileSync(report, "utf8")) as number[];
  assert.equal(pids.length, 2);
  await until("no process is left", () => !pids.some(isRunning), 5_000, 20);
  assert.deepEqual(daemonsIn([tmp]), [], "no daemon is left");
  assert.deepEqual(readdirSync(tmp), [], "no directory is left");
}

test("ambient variables and the real home reach neither the test process nor its children", async (t) => {
  const dir = tempDir("ll-harness-", t);
  const report = join(dir, "env.json");
  const file = writeFixture(dir, `
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({ own: process.env, child: util.testEnv(), home: homedir() }));
  `);
  const ambient = { LOAD_LOCK_LABEL_PREFIX: "bwrap", LOAD_LOCK_NO_SPAWN: "1", OMAC_SOCKET: "/x", XDG_CONFIG_HOME: "/x", HOME: "/x", USERPROFILE: "/x" };
  const r = await runNode([file], { env: testEnv({ ...ambient, LL_TEST_TMP: dir }) });
  assert.equal(r.code, 0, r.stderr);
  const seen = JSON.parse(readFileSync(report, "utf8"));
  for (const env of [seen.own, seen.child]) {
    for (const key of ["LOAD_LOCK_LABEL_PREFIX", "LOAD_LOCK_NO_SPAWN", "OMAC_SOCKET", "XDG_CONFIG_HOME"]) assert.equal(env[key], undefined, key);
    assert.ok(env.HOME.startsWith(dir), env.HOME);
    assert.equal(env.USERPROFILE, env.HOME);
    assert.ok(env.PATH);
  }
  assert.equal(seen.home, seen.own.HOME);
});

test("a load-lock on PATH reaches neither the test process nor its children, what is beside it does", { skip: process.platform === "win32" }, async (t) => {
  const dir = tempDir("ll-harness-", t);
  const report = join(dir, "path.json");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "load-lock"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync(process.execPath, join(bin, "node"));
  const file = writeFixture(dir, `
    const env = util.testEnv();
    const node = spawnSync("node", ["-p", "1 + 1"], { env, encoding: "utf8" }).stdout;
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({ own: pathBinCandidates(), child: pathBinCandidates(process.platform, env), node }));
  `);
  const r = await runNode([file], { env: testEnv({ LL_TEST_TMP: dir, PATH: `${bin}/:${bin}` }) });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(report, "utf8")), { own: [], child: [], node: "2\n" });
});

test("a failed assertion leaves no process and no directory", async (t) => {
  const dir = tempDir("ll-harness-", t);
  const tmp = nestedTmp(t);
  const report = join(dir, "pids.json");
  const file = writeFixture(dir, `test("fails", async (t) => {${busyTest(report)} assert.fail("on purpose"); });
    test("next", async () => {
      await util.delay(2_000);
      assert.deepEqual(util.daemonsIn([${JSON.stringify(tmp)}]), [], "no daemon while the file goes on");
    });`);
  const r = await runNode(["--test", file], { env: testEnv({ LL_TEST_TMP: tmp }) });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /on purpose/);
  assert.doesNotMatch(r.stdout, /no daemon while/);
  await assertNothingLeft(tmp, report);
});

// SIGTERM is how the runner ends a file on its time bound, SIGHUP a closed terminal.
for (const signal of ["SIGTERM", "SIGHUP"] as const) {
  test(`a test file ended by ${signal} leaves no process and no directory`, async (t) => {
    const dir = tempDir("ll-harness-", t);
    const tmp = nestedTmp(t);
    const report = join(dir, "pids.json");
    const file = writeFixture(dir, `test("hangs", async (t) => {${busyTest(report)} await new Promise(() => {}); });`);
    const child = trackChild(spawn(process.execPath, [file], { env: testEnv({ LL_TEST_TMP: tmp }), stdio: "ignore" }), t);
    const exited = new Promise((r) => child.once("exit", r));
    await until("the fixture is busy", () => existsSync(report), 30_000);
    child.kill(signal);
    await exited;
    await assertNothingLeft(tmp, report);
  });
}

test("directories are removed on a Linux machine without ps", { skip: process.platform !== "linux" }, async (t) => {
  const dir = tempDir("ll-harness-", t);
  const tmp = nestedTmp(t);
  const file = writeFixture(dir, `test("creates", (t) => { util.tempDir("ll-x-", t); });`);
  const r = await runNode(["--test", file], { env: testEnv({ LL_TEST_TMP: tmp, PATH: dir }) });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(readdirSync(tmp), []);
});

test("a zombie nobody reaps does not count as running", { skip: process.platform !== "linux" }, async (t) => {
  const parent = trackChild(spawn("sh", ["-c", "sleep 0.2 & echo $!; exec sleep 60"], { stdio: ["ignore", "pipe", "ignore"] }), t);
  const [line] = (await once(parent.stdout!, "data")) as [Buffer];
  const pid = Number(line);
  assert.ok(isRunning(parent.pid!));
  await until("the child is a zombie", () => /\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")), 5_000, 20);
  assert.equal(isRunning(pid), false);
});

test("the sockets of a state dir under a home fit in what macOS allows, in a fixture too", (t) => {
  const base = tmpBase("darwin");
  for (const tmp of [base, join(base, basename(nestedTmp(t)))]) {
    const dir = join(tmp, "ll-daemon-XXXXXX", ".local", "state", "load-lock");
    for (const path of [mainSocketPath(dir), sandboxSocketPath(dir)]) assert.ok(path.length <= maxSocketPathBytes("darwin"), path);
  }
});

test("test files that start processes or need directories go through testutil, imported first", () => {
  for (const name of readdirSync(SOURCES).filter((n) => n.endsWith(".test.ts"))) {
    const source = readFileSync(join(SOURCES, name), "utf8");
    assert.doesNotMatch(source, /import [^;]*\bmkdtempSync\b/, `${name}: use tempDir()`);
    if (/\bchild_process\b|\btestutil\.js\b/.test(source)) {
      assert.match(source, /^(?:\/\*[\s\S]*?\*\/\s*)?import [^;]*"\.\/testutil\.js";/, `${name}: import testutil first`);
    }
  }
});
