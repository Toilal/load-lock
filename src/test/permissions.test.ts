/**
 * Who may read the state files and reach the sockets: the user alone, whatever
 * the umask and whatever an earlier start left, unless the group is let in.
 */
import { cliMainPath, daemonEnv, daemonsIn, daemonMainPath, homeEnv, onCleanup, probe, runCli, setEnv, startDaemon, tempDir, trackChild, until } from "./testutil.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join } from "node:path";
import { Daemon } from "../core/daemon.js";
import { restrictStateDir } from "../shared/permissions.js";

const skip = process.platform === "win32" && "POSIX permissions";

const modeOf = (path: string) => "0" + (statSync(path).mode & 0o7777).toString(8);

/** Modes of everything under `dir`, by relative path. */
function modesIn(dir: string): Record<string, string> {
  return Object.fromEntries((readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => [name, modeOf(join(dir, name))]));
}

/** The sandbox socket is bound last: a daemon that listens on it has set every permission. */
const sandboxListens = (dir: string) => until("sandbox socket listens", () => probe(join(dir, "sandbox", "daemon.sock")), 15_000, 50);

/** Starts a daemon under `umask` at the default location of `home`. */
async function startAtHome(t: TestContext, home: string, umask: string, extra: Record<string, string> = {}): Promise<{ dir: string; env: Record<string, string> }> {
  const dir = join(home, ".local", "state", "load-lock");
  const env = homeEnv(home, extra);
  const sock = join(dir, "daemon.sock");
  trackChild(
    spawn("sh", ["-c", `umask ${umask}; exec "$@"`, "sh", process.execPath, daemonMainPath, "--state-dir", dir, "--socket", sock], { env, stdio: "ignore" }),
    t,
  );
  await until("daemon listens", () => probe(sock), 15_000, 50);
  await sandboxListens(dir);
  const r = await runCli({ env }, ["acquire", "--op-key", "op", "--reason", "r"]);
  assert.equal(r.code, 0, r.stderr);
  return { dir, env };
}

test("under umask 002, a new state dir is 0700, its files and sockets 0600", { skip }, async (t) => {
  const { dir } = await startAtHome(t, tempDir("ll-perm-", t), "002");
  assert.equal(modeOf(dir), "0700");
  assert.equal(modeOf(join(dir, "..")), "0775", "the parents it creates follow the umask");
  assert.deepEqual(modesIn(dir), {
    "daemon.json": "0600",
    "daemon.lock": "0600",
    "daemon.log": "0600",
    "daemon.sock": "0600",
    "journal.json": "0600",
    "runtimes.json": "0600",
    sandbox: "0700",
    "sandbox/daemon.sock": "0600",
  });
});

const STATE_FILES = [".journal.json.tmp-1", "config.json", "config.json.corrupt", "daemon.log", "daemon.log.1", "journal.json", "journal.json.corrupt", "runtimes.json"];

function fillLoosely(dir: string): void {
  mkdirSync(join(dir, "sandbox"), { recursive: true });
  for (const name of STATE_FILES) writeFileSync(join(dir, name), "[]");
  writeFileSync(join(dir, "config.json"), '{ "config": {} }');
  writeFileSync(join(dir, "notes.txt"), "");
  symlinkSync("notes.txt", join(dir, "daemon.lock.link"));
  for (const name of [...STATE_FILES, "notes.txt"]) chmodSync(join(dir, name), 0o644);
  for (const path of [dir, join(dir, "sandbox")]) chmodSync(path, 0o775);
}

test("a daemon restricts what an existing state dir holds, and nothing that is not its own", { skip }, async (t) => {
  const home = tempDir("ll-perm-", t);
  fillLoosely(join(home, ".local", "state", "load-lock"));
  const { dir } = await startAtHome(t, home, "022");
  assert.equal(modeOf(dir), "0700");
  const { "notes.txt": notes, "daemon.lock.link": _link, sandbox, ...rest } = modesIn(dir);
  assert.equal(notes, "0644");
  assert.equal(sandbox, "0700");
  for (const name of STATE_FILES) assert.ok(name in rest, `${name} is still there`);
  assert.deepEqual([...new Set(Object.values(rest))], ["0600"], JSON.stringify(rest));
});

test("a state dir the user chose keeps its mode, its files and sockets are still restricted", { skip }, async (t) => {
  const dir = tempDir("ll-perm-", t);
  fillLoosely(dir);
  await startDaemon(t, dir);
  await sandboxListens(dir);
  assert.equal(modeOf(dir), "0775");
  assert.equal(modeOf(join(dir, "sandbox")), "0700");
  for (const name of [...STATE_FILES, "daemon.sock"]) assert.equal(modeOf(join(dir, name)), "0600", name);
});

test("a user without a home still gets a daemon on the state dir they name", { skip }, (t) => {
  const dir = tempDir("ll-perm-", t);
  writeFileSync(join(dir, "journal.json"), "[]");
  chmodSync(join(dir, "journal.json"), 0o644);
  setEnv({ HOME: "", USERPROFILE: "" }, t);
  const { homedir, userInfo } = os;
  onCleanup(t, () => {
    Object.assign(os, { homedir, userInfo });
    syncBuiltinESMExports();
  });
  const none = () => {
    throw Object.assign(new Error("no home"), { code: "ENOENT" });
  };
  Object.assign(os, { homedir: none, userInfo: none });
  syncBuiltinESMExports();
  assert.deepEqual(restrictStateDir(dir), []);
  assert.equal(modeOf(join(dir, "journal.json")), "0600");
});

test("LOAD_LOCK_SOCKET_MODE=0660 lets the group reach the sandbox socket, not the main one nor the files", { skip }, async (t) => {
  const home = tempDir("ll-perm-", t);
  const state = join(home, ".local", "state", "load-lock");
  mkdirSync(state, { recursive: true });
  // The bit is refused for a group the user is not in, such as the one macOS gives to what is made under /tmp.
  chownSync(state, process.getuid!(), process.getgid!());
  chmodSync(state, 0o2755);
  assert.equal(modeOf(state), "02755");
  const { dir } = await startAtHome(t, home, "077", { LOAD_LOCK_SOCKET_MODE: "0660" });
  assert.equal(modeOf(dir), "02710", "the setgid bit, which gives what is in it its group, is kept");
  const { sandbox, "daemon.sock": main, "sandbox/daemon.sock": sandboxed, ...files } = modesIn(dir);
  assert.equal(parseInt(sandbox, 8) & 0o777, 0o710);
  assert.deepEqual([main, sandboxed], ["0600", "0660"]);
  assert.deepEqual([...new Set(Object.values(files))], ["0600"], JSON.stringify(files));
});

test("any other LOAD_LOCK_SOCKET_MODE leaves the sandbox socket 0600, and status says so", { skip }, async (t) => {
  const { dir, env } = await startAtHome(t, tempDir("ll-perm-", t), "022", { LOAD_LOCK_SOCKET_MODE: "0666" });
  assert.equal(modeOf(join(dir, "sandbox", "daemon.sock")), "0600");
  assert.equal(modeOf(dir), "0700");
  const { warnings } = JSON.parse((await runCli({ env }, ["status", "--json"])).stdout);
  assert.deepEqual(warnings, ['LOAD_LOCK_SOCKET_MODE is "0666", neither 0600 nor 0660; the sandbox socket is 0600']);
});

test("the sockets have their mode from their creation, no chmod goes through their paths, and the umask is put back", { skip }, async (t) => {
  const dir = tempDir("ll-perm-", t);
  const changed: string[] = [];
  const { chmodSync: chmod } = fs;
  const umask = process.umask(0);
  onCleanup(t, () => {
    process.umask(umask);
    fs.chmodSync = chmod;
    syncBuiltinESMExports();
  });
  fs.chmodSync = (path, mode) => {
    changed.push(String(path));
    chmod(path, mode);
  };
  syncBuiltinESMExports();
  const daemon = new Daemon({ stateDir: dir, socket: join(dir, "daemon.sock") });
  onCleanup(t, () => daemon.stop());
  await daemon.start();
  assert.deepEqual(changed, [], "everything is created with its mode");
  for (const [name, mode] of Object.entries(modesIn(dir))) assert.equal(mode, name === "sandbox" ? "0700" : "0600", name);
  assert.equal(process.umask(), 0);
});

test("a client that may not open the socket says so, and starts no daemon", { skip: skip || (process.getuid?.() === 0 && "root opens everything") }, async (t) => {
  const d = await startDaemon(t);
  chmodSync(d.sock, 0);
  for (const extra of [{}, { LOAD_LOCK_NO_SPAWN: "1" }] as Record<string, string>[]) {
    const { code, stderr } = await runCli({ env: { ...d.env, ...extra } }, ["status"]);
    assert.equal(code, 70);
    assert.ok(stderr.startsWith(`load-lock: access to the load-lock socket ${d.sock} is denied`), stderr);
  }
  assert.deepEqual(daemonsIn([d.dir]), [d.child.pid]);
});

test("a client creates the state dir and its spawn lock for the user only", { skip }, async (t) => {
  const base = tempDir("ll-perm-", t);
  const dir = join(base, "state");
  const out = join(base, "modes");
  const entry = join(base, "daemon.mjs");
  writeFileSync(
    entry,
    `import { renameSync, statSync, writeFileSync } from "node:fs";
     const modes = ["", "/spawn.lock", "/spawn.lock/info"].map((p) => (statSync(${JSON.stringify(dir)} + p).mode & 0o777).toString(8));
     writeFileSync(${JSON.stringify(out)} + ".tmp", modes.join(" "));
     renameSync(${JSON.stringify(out)} + ".tmp", ${JSON.stringify(out)});`,
  );
  const env = { ...daemonEnv(dir), LOAD_LOCK_DAEMON_BIN: entry };
  trackChild(spawn("sh", ["-c", 'umask 0; exec "$@"', "sh", process.execPath, cliMainPath, "status"], { env, stdio: "ignore" }), t);
  await until("the daemon entry ran", () => existsSync(out), 15_000, 50);
  assert.equal(readFileSync(out, "utf8"), "700 700 600");
});
