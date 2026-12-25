/**
 * Cross-platform transport seam: endpoint paths, liveness probing, stale
 * endpoint cleanup, and process-group termination.
 *
 * POSIX (Linux/macOS): Unix-domain socket at `<state dir>/daemon.sock`,
 * stale-socket cleanup by unlink, process groups via kill(-pgid, sig).
 * A second socket for sandboxed clients is alone in `<state dir>/sandbox/`,
 * so a sandbox can be granted that directory and nothing else.
 *
 * Windows: named pipe `\\.\pipe\load-lock-<user>` (Node's `net` module accepts
 * `\\.\pipe\...` paths in connect/listen transparently, so client and
 * daemon need no other changes). Named pipes are kernel objects, not
 * filesystem entries: there is no stale file to clean (a lost pipe simply
 * stops existing), and existsSync() on a pipe path can block — callers
 * must use probeTransport() instead. There are no POSIX process groups;
 * job termination uses `taskkill /PID <pid> /T` to kill the tree.
 */
import { connect } from "node:net";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { win32 as winPath, posix as posixPath } from "node:path";
import { spawn } from "node:child_process";

export const DEFAULT_PIPE_NAME = "load-lock";

export function isWindows(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}

/** Path join that follows the *target* platform, not the host running the code. */
function pathJoin(platform: NodeJS.Platform, ...segments: string[]): string {
  return (isWindows(platform) ? winPath : posixPath).join(...segments);
}

/** Windows named-pipe endpoint for the given pipe name. */
export function namedPipePath(name: string = DEFAULT_PIPE_NAME): string {
  return `\\\\.\\pipe\\${name}`;
}

/**
 * One pipe name per user, since pipe names are machine-wide. Windows user
 * names ignore case and never hold `=`, so different users get different names.
 */
function userPipeName(env: NodeJS.ProcessEnv): string {
  const user = (env.USERNAME || userInfo().username).toLowerCase();
  return `${DEFAULT_PIPE_NAME}-${user.replace(/[^a-z0-9._-]/gu, (c) => `=${c.codePointAt(0)!.toString(16)}=`)}`;
}

/** homedir() repeats an empty HOME, which would make the state dir relative to the current directory. */
function userHome(): string {
  return homedir() || userInfo().homedir;
}

/**
 * Resolve the state directory. Precedence: explicit override >
 * LOAD_LOCK_STATE_DIR > platform default (POSIX: XDG_STATE_HOME or
 * ~/.local/state; Windows: %LOCALAPPDATA% or %USERPROFILE%\AppData\Local),
 * each + "/load-lock"; without HOME or USERPROFILE, the user's home from the
 * system. The platform is an argument so tests can exercise the Windows
 * branches on Linux.
 */
export function resolveStateDir(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  override?: string,
): string {
  if (override) return override;
  if (env.LOAD_LOCK_STATE_DIR) return env.LOAD_LOCK_STATE_DIR;
  if (isWindows(platform)) {
    const base = env.LOCALAPPDATA || pathJoin(platform, env.USERPROFILE || userHome(), "AppData", "Local");
    return pathJoin(platform, base, "load-lock");
  }
  const xdg = env.XDG_STATE_HOME || pathJoin(platform, env.HOME || userHome(), ".local", "state");
  return pathJoin(platform, xdg, "load-lock");
}

/**
 * Environment variables omac (oh-my-agentic-coder) sets ONLY for the
 * sandboxed inner process of `omac start` / `omac serve`, never for a
 * skill sidecar (sidecars run on the host and must keep auto-spawning).
 * Verified against omac v0.14.0 source:
 *  - set for the sandbox child: internal/cli/start.go:902 (OMAC_SOCKET),
 *    :947 (OMAC_FACADE_TOKEN); internal/cli/serve.go:1852, :1859;
 *  - sidecar env is built from scratch, not inherited
 *    (internal/supervisor/supervisor.go:279 `cmd.Env = s.buildEnv(...)`,
 *    :340-389): host passthrough of PATH/HOME/USER/LANG/LC_ALL/LC_CTYPE/
 *    TMPDIR plus the skill's own passthrough/config/secrets and
 *    SIDECAR_PORT, SIDECAR_SKILL, OMAC_WORKDIR, OMAC_HARNESS_SKILLS_DIR —
 *    neither marker.
 * A bare `omac sandbox run` sets neither marker (it is the low-level
 * primitive; agent sessions go through start/serve).
 */
export const OMAC_SANDBOX_MARKERS = ["OMAC_FACADE_TOKEN", "OMAC_SOCKET"] as const;

/** The omac sandbox marker present in `env`, if any. */
export function omacSandboxMarker(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return OMAC_SANDBOX_MARKERS.find((k) => !!env[k]);
}

/** The state dir's main socket (POSIX). */
export function mainSocketPath(stateDir: string): string {
  return posixPath.join(stateDir, "daemon.sock");
}

/** The directory sandbox recipes grant: it holds the sandbox socket only. */
export function sandboxDir(stateDir: string): string {
  return posixPath.join(stateDir, "sandbox");
}

/** The socket sandboxed clients use (POSIX). */
export function sandboxSocketPath(stateDir: string): string {
  return posixPath.join(sandboxDir(stateDir), "daemon.sock");
}

/** Longest AF_UNIX path the platform accepts (sun_path minus its NUL). */
export function maxSocketPathBytes(platform: NodeJS.Platform = process.platform): number {
  return platform === "linux" ? 107 : 103;
}

/**
 * Resolve the transport endpoint. Precedence: explicit override >
 * LOAD_LOCK_SOCKET > platform default (Windows: named pipe; POSIX:
 * <state dir>/daemon.sock, or the sandbox socket inside an omac sandbox).
 * The same precedence rules are used by every caller, so the CLI, MCP
 * server, hooks, and the daemon all agree on the endpoint without further
 * coordination.
 */
export function resolveSocketPath(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  override?: string,
): string {
  if (override) return override;
  if (env.LOAD_LOCK_SOCKET) return env.LOAD_LOCK_SOCKET;
  if (isWindows(platform)) return namedPipePath(userPipeName(env));
  const dir = resolveStateDir(platform, env);
  return omacSandboxMarker(env) ? sandboxSocketPath(dir) : mainSocketPath(dir);
}

/**
 * Probe whether a daemon is listening on the endpoint (UDS or named
 * pipe — Node's connect handles both). Never throws.
 */
export function probeTransport(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(path);
    let settled = false;
    const done = (v: boolean) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    s.once("connect", () => {
      // Not end(): a daemon that hangs never closes its side, and would keep this process alive.
      s.destroy();
      done(true);
    });
    s.once("error", () => {
      s.destroy();
      done(false);
    });
  });
}

/**
 * Remove a stale endpoint left behind by a crashed daemon.
 * POSIX: unlink the socket file (a crashed daemon leaves it behind).
 * Windows: no-op — named pipes are kernel objects and vanish when the
 * last handle closes, so there is nothing to clean up.
 */
export function removeStaleEndpoint(path: string, platform: NodeJS.Platform = process.platform): void {
  if (isWindows(platform)) return;
  try {
    unlinkSync(path);
  } catch {
    /* already gone — fine */
  }
}

/**
 * Terminate a job process tree. POSIX: negative-pid group kill (callers
 * spawn jobs detached, so pgid === child pid). Windows: `taskkill /PID
 * <pid> /T` (tree kill; add /F for the uncatchable SIGKILL equivalent —
 * plain taskkill posts WM_CLOSE, which console processes don't handle).
 * Fire-and-forget; never throws.
 */
export function killProcessGroup(
  pid: number,
  signal: "SIGTERM" | "SIGINT" | "SIGKILL",
  platform: NodeJS.Platform = process.platform,
): void {
  if (isWindows(platform)) {
    const args = ["/PID", String(pid), "/T"];
    if (signal === "SIGKILL") args.push("/F");
    try {
      const child = spawn("taskkill", args, { stdio: "ignore", windowsHide: true });
      child.once("error", () => {
        /* taskkill missing — nothing we can do; swallow */
      });
    } catch {
      /* never fatal */
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    /* group already gone */
  }
}

/**
 * Whether a process of the group still runs. POSIX only: false on Windows,
 * which has no groups. On Linux a zombie does not count, since a container
 * whose init reaps nothing keeps them forever.
 */
export function processGroupAlive(pgid: number, platform: NodeJS.Platform = process.platform): boolean {
  if (isWindows(platform)) return false;
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  if (platform !== "linux") return true;
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return true;
  }
  return pids.some((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return Number(pgrp) === pgid && state !== "Z" && state !== "X";
    } catch {
      return false;
    }
  });
}
