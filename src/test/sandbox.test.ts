/**
 * Issue #29: sandboxed thin clients.
 *
 *  - Client-only mode (LOAD_LOCK_NO_SPAWN): with the env set and the socket
 *    unreachable, the client must NEVER auto-spawn a daemon and must fail
 *    loudly, pointing at the Sandboxes section of docs/OPERATIONS.md.
 *  - Holder-label prefixing (labelPrefix / LOAD_LOCK_LABEL_PREFIX) so
 *    sandboxed clients are identifiable in the dashboard.
 */
import { type CleanupScope, daemonEnv, delay, probe, runCli, setEnv, startDaemon, tempDir } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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
