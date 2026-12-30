/**
 * Session-derived agent identity (issue #49, umbrella #47 item 1).
 *
 * The daemon routes offers, `pending` and op-key duplicate suppression by
 * agentId, so the id must be "one per harness session": the same for every
 * call a session makes (whichever wiring — CLI, MCP server, hook — made it),
 * and different between sessions. Resolution order:
 *
 *   1. explicit override: `--agent` / `agent_id` (callers pass it as
 *      `override`) or `LOAD_LOCK_AGENT`;
 *   2. a harness session env var, where the harness exports one to the
 *      processes it spawns (see HARNESS_SESSION_ENV);
 *   3. the stable harness ancestor process: walk up from the caller's
 *      parent past shells and launcher wrappers (npm/npx, env, ...) to the
 *      first real ancestor, identified by pid + start time (pid-reuse
 *      safe). Linux reads /proc; macOS asks `ps` (issue #108); elsewhere
 *      this step is skipped;
 *   4. the caller's fallback (the CLI's legacy `cli:$USER@$HOSTNAME`).
 *
 * Pure apart from reading /proc or running `ps`; every input is injectable
 * for tests.
 */
import { readFileSync, readlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import { procStat } from "./proc-stat.js";

export type IdentitySource = "override" | "env" | "harness-env" | "ancestor" | "fallback";

export interface SessionIdentity {
  /** The agentId sent to the daemon. */
  id: string;
  /** Short human-readable label for holder lists (defaults to the id). */
  label: string;
  source: IdentitySource;
  /**
   * The harness process, `proc:<pid>:<start time>`, when it runs this session
   * alone: requests acquired from it are the session's whatever their agent id.
   */
  harness?: string;
}

/**
 * Harness session env vars exported to child processes (verified only; a
 * harness that is not listed falls through to the ancestor walk).
 *
 * - Claude Code (2.1.x): `CLAUDE_CODE_SESSION_ID` in tool/hook/MCP children;
 *   the same value hooks receive on stdin as `session_id`. After `/clear` the
 *   tools and hooks get another id, while an MCP server keeps the one it was
 *   started with; the process stays the same.
 * - OpenCode (2.x): the bash tool exports `OPENCODE_SESSION_ID` = the
 *   session's `sessionID`, which is exactly the agentId the native plugin
 *   uses — so CLI calls from an OpenCode shell share the plugin's identity
 *   (hence no prefix).
 */
export const HARNESS_SESSION_ENV: { env: string; harness: string; id: (sid: string) => string; oneSessionPerProcess?: true }[] = [
  { env: "CLAUDE_CODE_SESSION_ID", harness: "claude-code", id: (sid) => "claude-code:" + sid, oneSessionPerProcess: true },
  { env: "OPENCODE_SESSION_ID", harness: "opencode", id: (sid) => sid },
];

/** Interpreters/shells that sit between a harness and the CLI per tool call. */
const SHELLS = new Set([
  "sh", "bash", "dash", "zsh", "ksh", "mksh", "fish", "tcsh", "csh", "nu", "pwsh", "busybox",
  "env", "timeout", "nohup", "setsid", "stdbuf", "nice", "xargs",
]);
/** Those of SHELLS that run one command only: what they start is not a shell of its own. */
const RUNNERS = new Set(["env", "timeout", "nohup", "setsid", "stdbuf", "nice", "xargs"]);
/** Launcher scripts recognized in argv[0..1] (node/bun running npm/npx, nested load-lock, plugin launcher). */
const WRAPPER_SCRIPTS = new Set([
  "npm", "npx", "npm-cli.js", "npx-cli.js", "pnpm", "pnpx", "yarn", "bunx", "load-lock", "load-lock.mjs",
]);

/** npm and npx overwrite their command line with one string, such as `npm exec @aron98/load-lock mcp`. */
const NPM_TITLE = /^(npm|npx) /;

/** Whether load-lock made this agent id from a session, a process or a user; else, an agent or a person chose it. */
export const isDerivedId = (agentId: string): boolean => /^(claude-code|hermes|proc|cli):|^(ses|agt)_/.test(agentId);

export interface ResolveOptions {
  /** Explicit id (e.g. `--agent` / `agent_id`); wins over everything. */
  override?: string;
  /** Used when nothing session-scoped is found. */
  fallback: string;
  env?: NodeJS.ProcessEnv;
  /** First process to inspect (default: the caller's parent). */
  startPid?: number;
  /** /proc root (tests plant a fake tree). Linux only. */
  procRoot?: string;
  /** `ps` runner (tests plant a fake process table). macOS only. */
  ps?: PsRunner;
  platform?: NodeJS.Platform;
}

export function sessionIdentity(opts: ResolveOptions): SessionIdentity {
  const env = opts.env ?? process.env;
  const override = opts.override?.trim();
  if (override) return { id: override, label: override, source: "override" };
  const envAgent = env.LOAD_LOCK_AGENT?.trim();
  if (envAgent) return { id: envAgent, label: envAgent, source: "env" };

  for (const h of HARNESS_SESSION_ENV) {
    const sid = env[h.env]?.trim();
    if (!sid) continue;
    const harness = h.oneSessionPerProcess && harnessProcess(opts)?.id;
    return { id: h.id(sid), label: `${h.harness}:${sid.slice(0, 8)}`, source: "harness-env", ...(harness ? { harness } : {}) };
  }

  const anc = harnessProcess(opts);
  if (anc) return { ...anc, source: "ancestor", harness: anc.id };
  return { id: opts.fallback, label: opts.fallback, source: "fallback" };
}

/** The harness the caller runs in, as an agent id; undefined when none is found. */
export function harnessProcess(opts: Omit<ResolveOptions, "fallback"> = {}): { id: string; label: string } | undefined {
  const reader = processReader(opts.platform, opts.procRoot, opts.ps);
  const anc = reader && harnessAncestor(opts.startPid ?? process.ppid, reader);
  return anc ? { id: `proc:${anc.pid}:${anc.startTime}`, label: `${anc.comm}:${anc.pid}` } : undefined;
}

/** The command line of the harness the caller runs in; empty when it cannot be read. */
export function harnessArgv(): string[] {
  const reader = processReader();
  const harness = reader && harnessAncestor(process.ppid, reader);
  return harness ? reader.argv(harness.pid) : [];
}

export interface ProcInfo {
  pid: number;
  ppid: number;
  comm: string;
  /**
   * Process start time: /proc/<pid>/stat field 22 (clock ticks since boot)
   * on Linux, epoch seconds from `ps -o lstart` on macOS.
   */
  startTime: string;
}

/** Reads one process's stat line and argv; null/[] when it is gone. */
export interface ProcReader {
  stat(pid: number): ProcInfo | null;
  argv(pid: number): string[];
}

/** Runs `ps` with the given args; stdout, or null when ps failed (no such pid). */
export type PsRunner = (args: string[]) => string | null;

export function runPs(args: string[]): string | null {
  // LC_ALL=C pins the lstart format (it is strftime %c, locale-dependent).
  const r = spawnSync("/bin/ps", args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 2000 });
  return r.status === 0 && typeof r.stdout === "string" ? r.stdout : null;
}

function processReader(platform: NodeJS.Platform = process.platform, procRoot = "/proc", ps: PsRunner = runPs): ProcReader | null {
  if (platform === "linux") return procfsReader(procRoot);
  return platform === "darwin" ? psReader(ps) : null;
}

function procfsReader(procRoot: string): ProcReader {
  return {
    stat: (pid) => readProc(pid, procRoot),
    argv: (pid) => {
      try {
        return readFileSync(join(procRoot, String(pid), "cmdline"), "utf8").split("\0");
      } catch {
        return [];
      }
    },
  };
}

/**
 * macOS has no /proc: `ps -o ppid=,lstart=,ucomm=` gives the parent, the
 * start time ("Fri Nov 27 17:15:58 2026" under LC_ALL=C, five tokens) and
 * the accounting name (rest of the line; may contain spaces). argv comes from
 * `ps -o args=`, which joins it with spaces — good enough for the basename
 * checks on argv[0..1] the wrapper test needs.
 */
export function psReader(ps: PsRunner): ProcReader {
  return {
    stat(pid) {
      const out = ps(["-o", "ppid=,lstart=,ucomm=", "-p", String(pid)])?.trim();
      if (!out) return null;
      const tok = out.split(/\s+/);
      const ppid = Number(tok[0]);
      const startTime = lstartSeconds(tok.slice(1, 6));
      const comm = tok.slice(6).join(" ").replace(/^-/, ""); // login shells show as "-zsh"
      if (!Number.isInteger(ppid) || !startTime || !comm) return null;
      return { pid, ppid, comm, startTime };
    },
    argv(pid) {
      return ps(["-ww", "-o", "args=", "-p", String(pid)])?.trim().split(/\s+/) ?? [];
    },
  };
}

/**
 * `lstart` tokens ("Fri Nov 27 17:15:58 2026" under LC_ALL=C) as epoch
 * seconds, the macOS start-time format. 1 s resolution: a pid reused within
 * the same second as the original start keeps the same value.
 */
function lstartSeconds(tok: string[]): string | null {
  if (tok.length !== 5) return null;
  const ms = Date.parse(tok.join(" "));
  return Number.isFinite(ms) ? String(Math.floor(ms / 1000)) : null;
}

/** One row of a whole-machine process snapshot. */
export interface ProcRow {
  pgid: number;
  /** Epoch seconds, same format as psReader's ProcInfo.startTime. */
  startTime: string;
}

/**
 * Whole process table in ONE `ps` call (issue #116): pid -> pgid + start
 * time, for the daemon's batched liveness sweep on macOS. null when ps
 * failed or printed nothing parseable — callers fall back to kill(pid, 0).
 * Unparseable lines are skipped.
 */
export function psProcessTable(ps: PsRunner = runPs): Map<number, ProcRow> | null {
  const out = ps(["-A", "-o", "pid=,pgid=,lstart="]);
  if (out == null) return null;
  const table = new Map<number, ProcRow>();
  for (const line of out.split("\n")) {
    const tok = line.trim().split(/\s+/);
    const pid = Number(tok[0]);
    const pgid = Number(tok[1]);
    const startTime = lstartSeconds(tok.slice(2, 7));
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(pgid) || !startTime) continue;
    table.set(pid, { pgid, startTime });
  }
  return table.size > 0 ? table : null;
}

export function parentPid(pid: number): number | undefined {
  return processReader()?.stat(pid)?.ppid;
}

/**
 * Whether this process is `pid` or runs under it, as the agent and its terminal do: undefined on Windows, or when it
 * cannot be read.
 */
export function holdsCaller(pid: number, startPid = process.pid, reader = processReader()): boolean | undefined {
  let current = startPid;
  for (let depth = 0; depth < 64; depth++) {
    if (current === pid) return true;
    if (current <= 1) return false;
    const parent = reader?.stat(current)?.ppid;
    if (parent === undefined) return undefined;
    current = parent;
  }
  return undefined;
}

/** The shell that runs this command, past the launchers in between; undefined when there is none, or on Windows. */
export function callingShell(startPid = process.ppid, reader = processReader()): number | undefined {
  let pid = startPid;
  for (let depth = 0; depth < 32 && pid > 1; depth++) {
    const p = reader?.stat(pid);
    if (!p) return undefined;
    if (!RUNNERS.has(p.comm) && !isLauncher(p, reader!)) return SHELLS.has(p.comm) ? pid : undefined;
    pid = p.ppid;
  }
  return undefined;
}

/**
 * Whether the pids this process reads are those of the daemon too, which runs as `daemonPid`: not in a sandbox or a container
 * with processes of its own, even one that shows the /proc of the machine.
 */
export function sharesPidsWith(daemonPid: number, reader = processReader(), self = ownPid()): boolean {
  return self === process.pid && (reader?.argv(daemonPid).slice(0, 8).some((arg) => /\bdaemon-main\.[jt]s$/.test(arg)) ?? false);
}

/** This process as its /proc names it. */
function ownPid(): number | undefined {
  if (process.platform !== "linux") return process.pid;
  try {
    return Number(readlinkSync("/proc/self"));
  } catch {
    return undefined;
  }
}

/** Whether `pid` holds the harness this process runs under; undefined when that cannot be read. */
export function holdsHarness(pid: number): boolean | undefined {
  const reader = processReader();
  const harness = reader && firstNonWrapper(process.ppid, reader);
  if (!harness) return undefined;
  return harness === "init" ? false : holdsCaller(pid, harness.pid, reader);
}

/** Process group of a pid; undefined on Windows, or when it cannot be read or lies outside this pid namespace. */
export function processGroup(pid: number, platform: NodeJS.Platform = process.platform, ps: PsRunner = runPs): number | undefined {
  if (platform === "win32") return undefined;
  if (platform === "darwin") return psProcessTable(ps)?.get(pid)?.pgid || undefined;
  return procStat(pid)?.pgid || undefined;
}

/** Process group of the harness this process runs under, init's when there is none; undefined when it cannot be read. */
export function harnessGroup(startPid = process.ppid): number | undefined {
  const reader = processReader();
  const harness = reader && firstNonWrapper(startPid, reader);
  return harness ? processGroup(harness === "init" ? 1 : harness.pid) : undefined;
}

export function readProc(pid: number, procRoot = "/proc"): ProcInfo | null {
  const stat = procStat(pid, procRoot);
  if (!stat || !Number.isInteger(stat.ppid) || !stat.startTime) return null;
  return { pid, ppid: stat.ppid, comm: stat.comm, startTime: stat.startTime };
}

const isWrapper = (p: ProcInfo, reader: ProcReader): boolean => SHELLS.has(p.comm) || isLauncher(p, reader);

function isLauncher(p: ProcInfo, reader: ProcReader): boolean {
  const argv = reader.argv(p.pid).slice(0, 2);
  return NPM_TITLE.test(argv[0] ?? "") || argv.some((a) => a && WRAPPER_SCRIPTS.has(basename(a)));
}

/**
 * First ancestor (starting at `startPid`, inclusive) that is not a shell or
 * launcher wrapper. null when the walk reaches init/launchd (pid <= 1) or
 * the process table is unreadable — an orphaned caller has no harness to
 * share an identity with. `source` is a /proc root or a ProcReader.
 */
export function harnessAncestor(startPid: number, source: string | ProcReader = "/proc"): ProcInfo | null {
  const found = firstNonWrapper(startPid, typeof source === "string" ? procfsReader(source) : source);
  return found === "init" ? null : found;
}

function firstNonWrapper(startPid: number, reader: ProcReader): ProcInfo | "init" | null {
  let pid = startPid;
  for (let depth = 0; depth < 32; depth++) {
    if (pid <= 1) return "init";
    const p = reader.stat(pid);
    if (!p) return null;
    if (!isWrapper(p, reader)) return p;
    pid = p.ppid;
  }
  return null;
}
