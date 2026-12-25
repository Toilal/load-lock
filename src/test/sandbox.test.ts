/**
 * Issue #29: sandboxed thin clients.
 *
 *  - Client-only mode (LOAD_LOCK_NO_SPAWN): with the env set and the socket
 *    unreachable, the client must NEVER auto-spawn a daemon and must fail
 *    loudly, pointing at the Sandboxes section of docs/OPERATIONS.md.
 *  - Holder-label prefixing (labelPrefix / LOAD_LOCK_LABEL_PREFIX) so
 *    sandboxed clients are identifiable in the dashboard.
 *  - The sandbox socket (<state dir>/sandbox/daemon.sock): alone in its
 *    directory, served by the same daemon as the main one, and all the
 *    bubblewrap recipe gives a sandbox.
 */
import {
  type CleanupScope,
  cliMainPath,
  daemonEnv,
  daemonMainPath,
  delay,
  probe,
  runCli,
  setEnv,
  startDaemon,
  tempDir,
  terminate,
  trackChild,
  until,
} from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, existsSync, lstatSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LLClient, ensureDaemon, noSpawnReason, noSpawnRequested } from "../shared/client.js";
import { ProtocolError } from "../shared/protocol.js";

const ACQ = (agentId: string, opKey: string, extra: Record<string, unknown> = {}) => ({
  agentId,
  opKey,
  reason: "sandbox test",
  ...extra,
});

/** State dir and socket path of a daemon that never ran; the dir does NOT exist. */
function freshDir(prefix: string, scope: CleanupScope): { dir: string; sock: string } {
  const dir = join(tempDir(prefix, scope), "state");
  return { dir, sock: join(dir, "daemon.sock") };
}

test("LOAD_LOCK_NO_SPAWN: no daemon spawned, loud error pointing at the docs", async (t) => {
  const { dir, sock } = freshDir("ll-nospawn-", t);
  setEnv({ LOAD_LOCK_NO_SPAWN: "1" }, t);
  const c = new LLClient({ socket: sock, stateDir: dir });
  await assert.rejects(
    () => c.connect(),
    (e: unknown) => {
      assert.ok(e instanceof ProtocolError);
      assert.equal(e.code, "unavailable");
      assert.ok(e.message.includes("LOAD_LOCK_NO_SPAWN"), "error names the env var");
      assert.ok(e.message.includes("docs/OPERATIONS.md"), "error points at the docs");
      assert.ok(e.message.includes("Sandboxes"), "error points at the Sandboxes section");
      assert.ok(e.message.includes(sock), "error names the unreachable socket");
      return true;
    },
  );
  // No daemon process was spawned: the state dir was never even created
  // (ensureDaemon creates it only when spawning) and nothing is listening.
  assert.equal(existsSync(dir), false, "no state dir created");
  assert.equal(await probe(sock), false, "nothing listening on the socket");
  await delay(1_000); // would-be spawner waits up to 10s; give it a beat
  assert.equal(existsSync(dir), false, "still no state dir after a wait");
  assert.equal(await probe(sock), false, "still no daemon after a wait");
});

test("LOAD_LOCK_NO_SPAWN: ensureDaemon refuses directly too", async (t) => {
  const { dir, sock } = freshDir("ll-nospawn2-", t);
  setEnv({ LOAD_LOCK_NO_SPAWN: "true" }, t);
  await assert.rejects(
    () => ensureDaemon(dir, sock),
    (e: unknown) => e instanceof ProtocolError && e.message.includes("docs/OPERATIONS.md"),
  );
  assert.equal(existsSync(dir), false, "ensureDaemon created nothing");
});

test("LOAD_LOCK_NO_SPAWN=0 disables client-only mode (daemon auto-spawns)", async (t) => {
  const { dir, sock } = freshDir("ll-nospawn0-", t);
  setEnv({ LOAD_LOCK_NO_SPAWN: "0" }, t);
  const c = new LLClient({ socket: sock, stateDir: dir });
  await c.connect();
  const hello = (await c.request("hello", {})) as any;
  assert.ok(hello.pid, "daemon spawned and reachable");
  c.close();
});

test("CLI under LOAD_LOCK_NO_SPAWN fails loudly with a docs pointer", async (t) => {
  const { dir } = freshDir("ll-nospawncli-", t);
  const res = await runCli({ env: { ...daemonEnv(dir), LOAD_LOCK_NO_SPAWN: "1" } }, ["status"]);
  assert.equal(res.code, 70, "unavailable -> exit 70");
  assert.ok(res.stderr.includes("docs/OPERATIONS.md"), "stderr points at the docs");
  assert.ok(res.stderr.includes("Sandboxes"), "stderr points at the Sandboxes section");
  assert.equal(existsSync(dir), false, "CLI spawned no daemon");
});

// ---- issue #109: client-only by default inside an omac sandbox ----------

test("omac sandbox marker detection: sandbox env vs sidecar env", () => {
  // Sandboxed inner process of `omac start`/`omac serve` (omac v0.14.0).
  for (const marker of ["OMAC_FACADE_TOKEN", "OMAC_SOCKET"]) {
    const env = { [marker]: "x" };
    assert.equal(noSpawnRequested(env), true, `${marker} alone means client-only`);
    assert.match(noSpawnReason(env)!, new RegExp(`omac sandbox: ${marker} is set`));
    assert.equal(noSpawnRequested({ ...env, LOAD_LOCK_NO_SPAWN: "0" }), false, "LOAD_LOCK_NO_SPAWN=0 overrides");
    assert.equal(noSpawnRequested({ ...env, LOAD_LOCK_NO_SPAWN: "" }), true, "empty NO_SPAWN does not override");
  }
  // The exact OMAC_*/SIDECAR_* vars omac's supervisor gives a host-side
  // sidecar (internal/supervisor/supervisor.go buildEnv): must still spawn.
  const sidecar = { SIDECAR_PORT: "4100", SIDECAR_SKILL: "x", OMAC_WORKDIR: "/w", OMAC_HARNESS_SKILLS_DIR: "/w/.claude/skills" };
  assert.equal(noSpawnRequested(sidecar), false, "sidecar env keeps auto-spawn");
  assert.equal(noSpawnRequested({ OMAC_FACADE_TOKEN: "" }), false, "empty marker is not a marker");
  assert.equal(noSpawnReason({ LOAD_LOCK_NO_SPAWN: "1", OMAC_SOCKET: "/s" }), "LOAD_LOCK_NO_SPAWN is set");
});

test("omac marker, no daemon: connect fails client-only and spawns nothing", async (t) => {
  const { dir, sock } = freshDir("ll-omac-", t);
  setEnv({ OMAC_FACADE_TOKEN: "test-token", LOAD_LOCK_NO_SPAWN: "" }, t);
  const c = new LLClient({ socket: sock, stateDir: dir });
  await assert.rejects(
    () => c.connect(),
    (e: unknown) => {
      assert.ok(e instanceof ProtocolError);
      assert.equal(e.code, "unavailable");
      assert.ok(e.message.includes("omac sandbox: OMAC_FACADE_TOKEN is set"), "error names the omac marker");
      assert.ok(e.message.includes("LOAD_LOCK_NO_SPAWN=0"), "error names the override");
      assert.ok(e.message.includes("docs/OPERATIONS.md"), "error points at the docs");
      return true;
    },
  );
  await assert.rejects(() => ensureDaemon(dir, sock), (e: unknown) => e instanceof ProtocolError);
  assert.equal(existsSync(dir), false, "no state dir created");
  await delay(1_000);
  assert.equal(existsSync(dir), false, "still no state dir after a wait");
  assert.equal(await probe(sock), false, "no daemon listening");
});

test("omac marker + LOAD_LOCK_NO_SPAWN=0: override spawns the daemon", async (t) => {
  const { dir, sock } = freshDir("ll-omac0-", t);
  setEnv({ OMAC_SOCKET: "/tmp/omac-x/bridge.sock", LOAD_LOCK_NO_SPAWN: "0" }, t);
  const c = new LLClient({ socket: sock, stateDir: dir });
  await c.connect();
  const hello = (await c.request("hello", {})) as any;
  assert.ok(hello.pid, "daemon spawned and reachable");
  c.close();
});

test("CLI with the omac marker exits 70 and spawns no daemon", async (t) => {
  const { dir } = freshDir("ll-omaccli-", t);
  const res = await runCli({ env: { ...daemonEnv(dir), OMAC_FACADE_TOKEN: "test-token" } }, ["status"]);
  assert.equal(res.code, 70, "unavailable -> exit 70");
  assert.ok(res.stderr.includes("omac sandbox"), "stderr names the omac sandbox");
  assert.equal(existsSync(dir), false, "CLI spawned no daemon");
});

test("daemon-side labelPrefix end-to-end: holder shows prefixed label", async (t) => {
  const d = await startDaemon(t);
  try {
    const c = d.client();
    const acq = (await c.request("acquire", ACQ("agentSbx", "sbx-1", { agentLabel: "issue-42 build", labelPrefix: "omac" }))) as any;
    assert.equal(acq.state, "granted");
    assert.equal(acq.entry.agentLabel, "omac:issue-42 build");
    const st = (await c.request("status", {})) as any;
    assert.equal(st.pools[0].holders[0].agentLabel, "omac:issue-42 build");
  } finally {
    await d.stop();
  }
});

test("LOAD_LOCK_LABEL_PREFIX env is injected by the shared client; explicit param wins", async (t) => {
  const d = await startDaemon(t);
  setEnv({ LOAD_LOCK_LABEL_PREFIX: "bwrap" }, t);
  try {
    const c = d.client();
    // injected from env when the acquire does not pass labelPrefix itself
    const a = (await c.request("acquire", ACQ("agentEnv", "env-1", { agentLabel: "cargo test" }))) as any;
    assert.equal(a.entry.agentLabel, "bwrap:cargo test");
    // an explicit labelPrefix overrides the env-injected one
    const b = (await c.request("acquire", ACQ("agentEnv", "env-2", { agentLabel: "x", labelPrefix: "omac" }))) as any;
    assert.equal(b.entry.agentLabel, "omac:x");
    // unprefixable clients (no label) still show the prefix via agentId fallback
    const e2 = (await c.request("acquire", ACQ("agentEnv2", "env-3", { pool: "heavy", weight: 1 }))) as any;
    assert.ok(String(e2.entry.agentLabel).startsWith("bwrap:"), `fallback label was ${e2.entry.agentLabel}`);
  } finally {
    await d.stop();
  }
});

// ---- the sandbox socket ---------------------------------------------------

const POSIX = process.platform !== "win32";

/** The sandbox socket of a state dir, once it listens. */
async function sandboxSock(dir: string): Promise<string> {
  const path = join(dir, "sandbox", "daemon.sock");
  await until("sandbox socket up", () => probe(path));
  return path;
}

test("both sockets reach the same daemon and budget; the sandbox one is alone in its directory", { skip: !POSIX }, async (t) => {
  const d = await startDaemon(t);
  try {
    const path = await sandboxSock(d.dir);
    assert.deepEqual(readdirSync(join(d.dir, "sandbox")), ["daemon.sock"]);
    const main = d.client();
    const boxed = new LLClient({ socket: path, stateDir: d.dir, spawnDaemon: false });
    assert.equal(((await main.request("hello")) as any).pid, d.child.pid);
    assert.equal(((await boxed.request("hello")) as any).pid, d.child.pid);
    assert.equal(((await boxed.request("acquire", ACQ("boxed", "b1"))) as any).state, "granted");
    assert.equal(((await main.request("acquire", ACQ("host", "h1"))) as any).state, "queued", "one budget");
    main.close();
    boxed.close();
    d.child.kill("SIGTERM");
    await until("daemon exits", () => d.child.exitCode !== null || d.child.signalCode !== null);
    assert.equal(existsSync(path), false, "removed on stop");
    assert.equal(existsSync(join(d.dir, "sandbox")), true, "its directory stays, a sandbox may hold a mount on it");
  } finally {
    await d.stop();
  }
});

test("whatever is left at the sandbox socket path is replaced at start", { skip: !POSIX }, async (t) => {
  const d = await startDaemon(t);
  try {
    const path = await sandboxSock(d.dir);
    await terminate(d.child, "SIGKILL");
    assert.ok(lstatSync(path).isSocket());
    const kept = join(d.dir, "kept");
    mkdirSync(kept);
    writeFileSync(join(kept, "file"), "");
    const leftovers: Record<string, () => void> = {
      "a socket": () => {},
      "a dangling link": () => symlinkSync(join(d.dir, "missing"), path),
      "a link to a directory": () => symlinkSync(kept, path),
      "a directory": () => mkdirSync(join(path, "x"), { recursive: true }),
      "a file": () => writeFileSync(path, ""),
    };
    for (const [name, leave] of Object.entries(leftovers)) {
      leave();
      try {
        await d.respawn();
        await until(`${name} replaced`, async () => lstatSync(path, { throwIfNoEntry: false })?.isSocket() === true && (await probe(path)));
      } finally {
        await d.stop();
        rmSync(path, { recursive: true, force: true });
      }
    }
    assert.ok(existsSync(join(kept, "file")), "a link's target is left alone");
  } finally {
    await d.stop();
  }
});

test("a sandbox socket that cannot be opened is reported and the daemon still serves", { skip: !POSIX }, async (t) => {
  const base = tempDir("ll-long-", t);
  const cases = {
    "path too long": join(base, "x".repeat(110)),
    "directory not usable": join(base, "file"),
  };
  mkdirSync(cases["directory not usable"]);
  writeFileSync(join(cases["directory not usable"], "sandbox"), "");
  for (const [name, dir] of Object.entries(cases)) {
    const sock = join(base, "d.sock");
    const env = { ...daemonEnv(dir), LOAD_LOCK_SOCKET: sock };
    const child = trackChild(spawn(process.execPath, [daemonMainPath, "--state-dir", dir, "--socket", sock], { stdio: "ignore", env }), t);
    try {
      await until("daemon up", () => probe(sock));
      const info = join(dir, "daemon.json");
      await until("failure recorded", () => existsSync(info) && /sandboxSocketError/.test(readFileSync(info, "utf8")));
      const r = await runCli({ env }, ["doctor", "--json"]);
      const report = JSON.parse(r.stdout);
      assert.equal(report.hello.pid, child.pid, name);
      assert.ok(report.warnings.some((w: string) => w.includes("cannot open the sandbox socket")), `${name}: ${report.warnings}`);
    } finally {
      await terminate(child);
    }
  }
});

/** A daemon whose sweep does not open again, during the test, a socket the test removes. */
async function startWithoutSweep(t: CleanupScope) {
  const d = await startDaemon(t, undefined, undefined, { LOAD_LOCK_SWEEP_MS: "60000" });
  // Before any request, only the sweep made at start writes the journal.
  await until("the first sweep is over", () => existsSync(join(d.dir, "journal.json")), undefined, 20);
  return d;
}

test("inside omac the client uses the sandbox socket, and the main one when only that is served", { skip: !POSIX }, async (t) => {
  for (const [socket, unreachable] of [["sandbox", "main"], ["main", "sandbox"]]) {
    const d = await startWithoutSweep(t);
    const path = await sandboxSock(d.dir);
    setEnv({ OMAC_SOCKET: "/tmp/omac-x/bridge.sock", LOAD_LOCK_STATE_DIR: d.dir, LOAD_LOCK_SOCKET: "" }, t);
    rmSync(unreachable === "main" ? d.sock : path);
    const c = new LLClient();
    assert.equal(((await c.request("hello")) as any).pid, d.child.pid, `${socket} socket`);
    c.close();
  }
});

test("inside omac, doctor and service stop find the daemon on the main socket when only that is served", { skip: !POSIX }, async (t) => {
  const d = await startWithoutSweep(t);
  try {
    rmSync(await sandboxSock(d.dir));
    const env = { ...d.env, OMAC_SOCKET: "/tmp/omac-x/bridge.sock", LOAD_LOCK_SOCKET: "" };
    const cli = (...args: string[]) => runCli({ ...d, env }, args);
    const report = JSON.parse((await cli("doctor", "--json")).stdout);
    assert.equal(report.socket, d.sock);
    assert.equal(report.socketExists, true);
    assert.equal(report.hello.pid, d.child.pid);

    rmSync(d.sock); // no socket is reachable, the daemon still runs
    const none = await cli("service", "stop");
    assert.match(none.stdout, /no daemon answers .*nothing cleaned/);
    assert.ok(existsSync(join(d.dir, "daemon.json")), "daemon.json of the running daemon kept");
  } finally {
    await d.stop();
  }
  const e = await startWithoutSweep(t);
  try {
    rmSync(await sandboxSock(e.dir));
    const env = { ...e.env, OMAC_SOCKET: "/tmp/omac-x/bridge.sock", LOAD_LOCK_SOCKET: "" };
    const stopped = await runCli({ ...e, env }, ["service", "stop"]);
    assert.ok(stopped.stdout.includes(`daemon (pid ${e.child.pid}) stopped`), stopped.stdout + stopped.stderr);
  } finally {
    await e.stop();
  }
});

test("a daemon given the sandbox path as its socket serves the main path too", { skip: !POSIX }, async (t) => {
  const { dir, sock } = freshDir("ll-swap-", t);
  mkdirSync(dir);
  const link = `${dir}-link`;
  symlinkSync(dir, link);
  for (const spelling of [dir, link]) {
    rmSync(join(dir, "sandbox"), { recursive: true, force: true });
    const boxed = join(spelling, "sandbox", "daemon.sock");
    const child = trackChild(
      spawn(process.execPath, [daemonMainPath, "--state-dir", dir, "--socket", boxed], { stdio: "ignore", env: daemonEnv(dir) }),
      t,
    );
    try {
      await sandboxSock(dir);
      assert.equal(await probe(sock), true, spelling);
    } finally {
      await terminate(child);
    }
  }
});

const BWRAP = spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-pid", "--unshare-net", "true"]).status === 0;

test("bubblewrap recipe: the sandbox reaches the daemon and has no access to the state files", { skip: !BWRAP && "bwrap not usable here" }, async (t) => {
  const d = await startDaemon(t);
  try {
    await sandboxSock(d.dir);
    const setup = d.client();
    await setup.request("configure", { reason: "write config.json", author: "test", config: {} }).catch(() => undefined);
    setup.close();
    const files = ["runtimes.json", "daemon.json", "config.json"];
    for (const f of files) if (!existsSync(join(d.dir, f))) writeFileSync(join(d.dir, f), "{}\n");
    const before = files.map((f) => readFileSync(join(d.dir, f), "utf8"));
    const inside = (...cmd: string[]) =>
      spawnSync(
        "bwrap",
        [
          "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--unshare-pid",
          "--tmpfs", d.dir, "--bind", join(d.dir, "sandbox"), join(d.dir, "sandbox"),
          "--setenv", "LOAD_LOCK_SOCKET", join(d.dir, "sandbox", "daemon.sock"),
          "--setenv", "LOAD_LOCK_NO_SPAWN", "1",
          ...cmd,
        ],
        { env: d.env, encoding: "utf8" },
      );
    const status = inside(process.execPath, cliMainPath, "status", "--json");
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).daemon.pid, d.child.pid);
    assert.equal(inside("ls", "-A", d.dir).stdout, "sandbox\n", "only the socket directory is visible");
    for (const f of files) inside("sh", "-c", 'echo changed > "$0"', join(d.dir, f));
    assert.deepEqual(files.map((f) => readFileSync(join(d.dir, f), "utf8")), before);
  } finally {
    await d.stop();
  }
});
