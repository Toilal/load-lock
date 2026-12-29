/**
 * Shared helpers for integration tests (not matched by the test-file pattern).
 *
 * Import this module first in a test file: loading it cuts process.env down to
 * an allow-list and points HOME / USERPROFILE at a temp directory, so neither
 * the code under test nor its children see the developer's environment. A
 * load-lock installed on PATH is hidden from them too.
 *
 * Everything a test starts or creates belongs to a CleanupScope (its test
 * context, or the whole file by default) and is gone when the scope ends, pass
 * or fail.
 */
import { after } from "node:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { LLClient } from "../shared/client.js";
import { hasExited, procStat } from "../shared/proc-stat.js";
import { pathBinCandidates } from "../shared/installs.js";
import { packageRoot } from "../shared/version.js";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..");
export const daemonMainPath = join(DIST, "core", "daemon-main.js");
export const cliMainPath = join(DIST, "cli", "main.js");
export const mcpMainPath = join(DIST, "mcp", "main.js");

/**
 * Where temporary directories go. The one macOS gives each user is so long that
 * the socket of a state dir under a home would not fit in a Unix socket path.
 */
export const tmpBase = (platform: NodeJS.Platform = process.platform): string => join(platform === "darwin" ? "/tmp" : tmpdir(), "opencode");

// LL_TEST_TMP lets the suite run on machines where tmpBase() is not writable.
const TMP_BASE = process.env.LL_TEST_TMP ?? tmpBase();
mkdirSync(TMP_BASE, { recursive: true });

// ------------------------------------------------------------------- cleanup

/** What cleanups attach to; a node:test TestContext is one. */
export interface CleanupScope {
  after(fn: () => Promise<void>): void;
}

export const fileScope: CleanupScope = { after: (fn) => after(fn) };

const cleanups = new WeakMap<CleanupScope, (() => unknown)[]>();

/** Run `fn` when the scope ends, last registered first, even if another cleanup fails. */
export function onCleanup(scope: CleanupScope, fn: () => unknown): void {
  const registered = cleanups.get(scope);
  if (registered) {
    registered.push(fn);
    return;
  }
  const fns = [fn];
  cleanups.set(scope, fns);
  scope.after(async () => {
    const errors: unknown[] = [];
    while (fns.length > 0) {
      try {
        await fns.pop()!();
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length > 0) throw errors[0];
  });
}

// Scopes do not end when the runner kills a file that exceeds its time bound,
// on Ctrl-C or when the terminal closes: what is still live then goes on process exit.
const liveChildren = new Set<ChildProcess>();
/** runNode() children still running, with their environment. */
const liveRuns = new Map<ChildProcess, Record<string, string>>();
const createdDirs: string[] = [];
process.on("exit", () => {
  for (const child of [...liveChildren, ...liveRuns.keys()]) child.kill("SIGKILL");
  killDaemonsIn(createdDirs);
  for (const dir of createdDirs) removeDir(dir);
});
process.once("SIGTERM", () => process.exit(143));
process.once("SIGINT", () => process.exit(130));
process.once("SIGHUP", () => process.exit(129));

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

/** A fresh directory, removed when the scope ends once every run and daemon using it is killed. */
export function tempDir(prefix: string, scope: CleanupScope = fileScope): string {
  const dir = mkdtempSync(join(TMP_BASE, prefix));
  createdDirs.push(dir);
  onCleanup(scope, async () => {
    for (const [child, env] of liveRuns) {
      if (Object.values(env).some((value) => value.includes(dir))) await terminate(child, "SIGKILL");
    }
    try {
      const pids = killDaemonsIn([dir]);
      await until(`daemons of ${dir} are gone`, () => !pids.some(isRunning), 5_000, 20);
    } finally {
      removeDir(dir);
    }
  });
  return dir;
}

/**
 * Daemons whose state dir is in one of `dirs`, auto-spawned ones included:
 * they are nobody's child, and the pid in daemon.json may be stale.
 */
export function daemonsIn(dirs: string[]): number[] {
  if (process.platform === "win32") return [];
  return listProcesses()
    .filter(([, args]) => args.includes("daemon-main.js") && dirs.some((dir) => args.includes(`--state-dir ${dir}`)))
    .map(([pid]) => pid);
}

/** Every process as [pid, command line]: from /proc on Linux, whose containers may have no `ps`. */
function listProcesses(): [number, string][] {
  if (process.platform === "linux") {
    return readdirSync("/proc")
      .filter((name) => /^\d+$/.test(name))
      .map((pid) => [Number(pid), readProcFile(pid, "cmdline").replaceAll("\0", " ")]);
  }
  // By its path: a cleanup may run while a test has changed PATH.
  const ps = spawnSync("/bin/ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (ps.status !== 0) throw new Error(`cannot list processes: ${ps.error ?? ps.stderr}`);
  return ps.stdout.split("\n").map((line) => [parseInt(line, 10), line]);
}

/** Empty once the process is gone. */
function readProcFile(pid: number | string, name: string): string {
  try {
    return readFileSync(`/proc/${pid}/${name}`, "utf8");
  } catch {
    return "";
  }
}

function killDaemonsIn(dirs: string[]): number[] {
  const pids = daemonsIn(dirs);
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* exited since the listing */
    }
  }
  return pids;
}

/** False for a zombie too: a container's init may never reap the orphans it inherits. */
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  const stat = procStat(pid);
  return stat !== null && !hasExited(stat);
}

/** Ends `child` with `signal` when the scope ends, if it still runs. */
export function trackChild<C extends ChildProcess>(child: C, scope: CleanupScope = fileScope, signal: NodeJS.Signals = "SIGKILL"): C {
  liveChildren.add(child);
  child.once("exit", () => liveChildren.delete(child));
  onCleanup(scope, () => terminate(child, signal));
  return child;
}

/** Signal `child` unless it has exited, escalate to SIGKILL after 3 s, and wait for its exit. */
export async function terminate(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const escalation = setTimeout(() => child.kill("SIGKILL"), 3_000);
    child.once("exit", () => {
      clearTimeout(escalation);
      resolve();
    });
    child.kill(signal);
  });
}

/** A process that does nothing for `seconds`, killed when the scope ends. */
export function spawnSleep(seconds: number, scope: CleanupScope = fileScope, detached = false): ChildProcess {
  return trackChild(spawn("sleep", [String(seconds)], { stdio: "ignore", detached }), scope);
}

/** Ids of `count` processes that were started, each leading its process group, and reaped. */
export async function deadPids(count: number): Promise<number[]> {
  return Promise.all(
    Array.from({ length: count }, async () => {
      const child = spawn(process.execPath, ["--version"], { stdio: "ignore", detached: true });
      await new Promise((resolve, reject) => {
        child.once("exit", resolve);
        child.once("error", reject);
      });
      return child.pid!;
    }),
  );
}

// --------------------------------------------------------------- environment

const ALLOWED_ENV =
  /^(PATH|TMPDIR|TMP|TEMP|TZ|LANG|LANGUAGE|LC_\w+|LL_TEST_TMP|NODE_V8_COVERAGE|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT)$/i;
/** How node:test tells this process that it runs under `node --test`. */
const RUNNER_ENV = /^NODE_TEST_/;

for (const key of Object.keys(process.env)) {
  if (!ALLOWED_ENV.test(key) && !RUNNER_ENV.test(key)) delete process.env[key];
}
process.env.HOME = process.env.USERPROFILE = tempDir("ll-home-");
// A real shortage must not lower the processes of a test, nor leave a unit in the systemd of the user.
process.env.LOAD_LOCK_LOWER_PRIORITY = "off";

/** PATH, each directory with a load-lock replaced by links to all else it holds: node is often beside it. */
function pathWithoutLoadLock(): string {
  const dirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  return dirs.map((dir) => (pathBinCandidates(process.platform, { PATH: dir }).length > 0 ? linksToOthers(dir) : dir)).join(delimiter);
}

function linksToOthers(dir: string): string {
  const links = tempDir("ll-path-");
  for (const name of readdirSync(dir)) {
    if (!/^load-lock(\.|$)/.test(name)) symlinkSync(resolve(dir, name), join(links, name));
  }
  return links;
}
process.env.PATH = pathWithoutLoadLock();

/** Environment for a child process: the allow-list, a temp home, then `extra`. */
export function testEnv(extra: Record<string, string> = {}): Record<string, string> {
  const { HOME: home, USERPROFILE: profile } = process.env;
  const allowed = Object.entries(process.env).filter(([key]) => ALLOWED_ENV.test(key));
  return { ...Object.fromEntries(allowed), HOME: home, USERPROFILE: profile, LOAD_LOCK_LOWER_PRIORITY: "off", ...extra } as Record<string, string>;
}

/** Child environment whose home is `home`, on every platform. */
export function homeEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return testEnv({ HOME: home, USERPROFILE: home, ...extra });
}

/** Set variables of this process, restored when the scope ends. */
export function setEnv(vars: Record<string, string>, scope: CleanupScope): void {
  for (const [key, value] of Object.entries(vars)) {
    const previous = process.env[key];
    onCleanup(scope, () => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
}

// -------------------------------------------------------------------- daemon

/** Liveness sweep interval of test daemons. */
const TEST_SWEEP_MS = 250;

export interface DaemonHandle {
  /** The process started last by startDaemon() or respawn(). */
  child: ChildProcess;
  dir: string;
  sock: string;
  env: Record<string, string>;
  /** A client that starts no daemon, closed when the scope ends: one left watching would keep the test file running. */
  client(): LLClient;
  /** Start another daemon on the same state dir and socket, once `child` is gone. */
  respawn(): Promise<ChildProcess>;
  stop(): Promise<void>;
}

/**
 * Plant a runnable load-lock copy: the built dist/ (minus tests), the real
 * package.json with a different version, node_modules symlinked to ours.
 */
export function plantRuntime(base: string, name: string, version: string): string {
  const root = realpathSync(packageRoot());
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  cpSync(join(root, "dist"), join(dir, "dist"), { recursive: true, filter: (src) => !src.startsWith(join(root, "dist", "test")) });
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  setCopyVersion(dir, version);
  return realpathSync(dir);
}

/** Write a planted copy's package.json with `version`, as an in-place update would. */
export function setCopyVersion(copy: string, version: string): void {
  const pkg = JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8"));
  writeFileSync(join(copy, "package.json"), JSON.stringify({ ...pkg, version }));
}

/** Where the daemon of the state dir `dir` listens: Windows has no socket files. */
const endpointOf = (dir: string): string => (process.platform === "win32" ? `\\\\.\\pipe\\${basename(dir)}` : join(dir, "daemon.sock"));

/** Environment of a daemon, and of its clients, on the state dir `dir`. */
export function daemonEnv(dir: string): Record<string, string> {
  return testEnv({
    LOAD_LOCK_STATE_DIR: dir,
    LOAD_LOCK_SOCKET: endpointOf(dir),
    LOAD_LOCK_SWEEP_MS: String(TEST_SWEEP_MS),
  });
}

/** Start a daemon on `dir`, a fresh state dir unless given, from `entry`, the build under test unless given, with `extra` in its environment. */
export async function startDaemon(
  scope: CleanupScope = fileScope,
  dir = tempDir("ll-daemon-", scope),
  entry = daemonMainPath,
  extra: Record<string, string> = {},
): Promise<DaemonHandle> {
  const sock = endpointOf(dir);
  const env = { ...daemonEnv(dir), ...extra };
  const launch = async () => {
    const child = trackChild(
      spawn(process.execPath, [entry, "--state-dir", dir, "--socket", sock], { stdio: "ignore", env }),
      scope,
      "SIGTERM", // a killed process leaves no coverage
    );
    await until("daemon listens", () => probe(sock), 15_000, 50);
    return child;
  };
  const handle: DaemonHandle = {
    child: await launch(),
    dir,
    sock,
    env,
    client: () => {
      const c = new LLClient({ socket: sock, stateDir: dir, spawnDaemon: false });
      onCleanup(scope, () => c.close());
      return c;
    },
    respawn: async () => (handle.child = await launch()),
    stop: () => terminate(handle.child),
  };
  return handle;
}

/** The shortest lease a stored configuration can have. */
export const SHORT_LEASE_MS = 10_000;

/** A daemon with one pool of `capacity`, whose untracked leases last SHORT_LEASE_MS. */
export function startShortLeaseDaemon(t: CleanupScope, capacity = 1): Promise<DaemonHandle> {
  const dir = tempDir("ll-lease-", t);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ config: { untrackedLeaseMs: SHORT_LEASE_MS, pools: { heavy: { capacity } } } }));
  return startDaemon(t, dir);
}

/** A pool name that `configure` refuses for a new pool. */
export const STORED_POOL = "my pool";
export const STORED_POOL_BRIEF = 'load-lock now: pool "heavy": 0/1 in use; another pool: 1/2 in use.';

/** A daemon whose stored config has STORED_POOL, with one of its two permits held. */
export async function startStoredPoolDaemon(t: CleanupScope): Promise<DaemonHandle> {
  const dir = tempDir("ll-pool-", t);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ config: { pools: { heavy: { capacity: 1 }, [STORED_POOL]: { capacity: 2 } } } }));
  const d = await startDaemon(t, dir);
  await d.client().request("acquire", { pool: STORED_POOL, agentId: "holder", opKey: "h", reason: "holding" });
  return d;
}

/** Restart the daemon of `d` as a client's next request is in flight: its connection drops with no answer. */
export async function restartDuringNextRequest(d: DaemonHandle): Promise<void> {
  await d.stop();
  const server = createServer((socket) => {
    socket.once("data", () => {
      socket.destroy();
      server.close(() => void d.respawn());
    });
  });
  await new Promise<void>((resolve) => server.listen(d.sock, resolve));
}

export function probe(sock: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(sock);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
  });
}

export function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function until(desc: string, fn: () => boolean | Promise<boolean>, timeoutMs = 15_000, step = 200): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for: ${desc}`);
    await delay(step);
  }
}

// ----------------------------------------------------------------- processes

/** `args` of a node command that runs `argv` as another harness would: with another ancestor process. */
export function inOtherHarness(argv: string[]): string[] {
  const run = 'require("node:child_process").spawn(process.execPath, process.argv.slice(1), { stdio: "inherit" }).on("exit", (code) => process.exit(code ?? 1))';
  return ["-e", run, "--", ...argv];
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run a Node script to its end: resolves once it exited and its output is drained. */
export function runNode(
  args: string[],
  opts: { env: Record<string, string>; cwd?: string; input?: string; timeoutMs?: number },
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: opts.env, cwd: opts.cwd });
    liveRuns.set(child, opts.env);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (s) => (stdout += s));
    child.stderr.setEncoding("utf8").on("data", (s) => (stderr += s));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out: node ${args.join(" ")}`));
    }, opts.timeoutMs ?? 60_000);
    child.once("close", (code) => {
      clearTimeout(timer);
      liveRuns.delete(child);
      resolve({ code, stdout, stderr });
    });
    child.once("error", (e) => {
      clearTimeout(timer);
      liveRuns.delete(child);
      reject(e);
    });
  });
}

/** Run the compiled CLI as a separate process in the given daemon's env. */
export function runCli(d: Pick<DaemonHandle, "env">, args: string[], input?: string, timeoutMs?: number): Promise<CliResult> {
  return runNode([cliMainPath, ...args], { env: d.env, input, timeoutMs });
}
