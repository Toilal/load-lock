/**
 * Runs a command under a held permit: the one lifecycle behind
 * `run_with_permit` (MCP server, OpenCode plugin) and `load-lock run`.
 *
 * The permit is checked before the command starts, associated with its
 * process group by `start_job`, and released when the command exits. When
 * processes of the group outlive the command, it is left to the daemon, whose
 * liveness sweep releases it once the group is gone.
 */
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { constants as osConstants } from "node:os";

import type { LLClient } from "./client.js";
import { JOB_MARK_ENV, jobMark } from "./job-mark.js";
import { captureOutput, type JobOutput, outputForCaller } from "./job-output.js";
import { type ErrorCode, isUnknownMethod, type PermitInfoResult, ProtocolError, type ReleaseParams, type ReleaseResult, type StatusResult } from "./protocol.js";
import { jobOf } from "./recognise.js";
import { isWindows, killProcessGroup, processGroupAlive } from "./transport.js";
import type { WaitableAdapterJob } from "./wait-completion.js";
import { type WindowsCommand, windowsCommand } from "./windows-command.js";
import { LAUNCHER_ARGS, type LauncherAnswer, launcherEnv, type LauncherOrder } from "./windows-launcher.js";

export interface PermitJob extends WaitableAdapterJob {
  /** Also the id of the job's process group (POSIX). */
  pid: number;
  permitToken: string;
  command: string;
  exitCode: number | null;
  exitPromise: Promise<number | null>;
  refreshHold: () => Promise<void>;
  /** Has the daemon learn nothing from this run, which is about to be stopped. */
  tellStopping: () => void;
  output?: JobOutput;
  /** See StartedResult.warning. */
  warning?: string;
  /** Resolves once the command has exited and, when its output goes through pipes, nothing writes to them any more. */
  closed: Promise<void>;
  /** A SIGTERM was sent, a SIGKILL follows. */
  stopping?: boolean;
}

export interface StartJobOpts {
  cwd?: string;
  /**
   * "capture" gives the end of the output in `job.output`; "inherit" passes the caller's stdio on; "file" leaves
   * the output in a file, whose path `onSpawn` is given, and is "inherit" when no file can be made.
   */
  stdio?: "capture" | "inherit" | "file";
  /** The `acquire` that got the permit, for a caller that gives it up when the command cannot start: another call told of the permit keeps it. */
  givenUp?: Pick<ReleaseParams, "givenUp" | "session">;
  /** Called as soon as the command runs, before its permit is associated. */
  onSpawn?: (pid: number, outputFile?: string) => void;
  /** Called as soon as the command has ended, whatever its background processes and its permit become. */
  onExit?: (exitCode: number) => void;
}

/** The command does not run under the permit; the message says why and what to do next. */
export class JobStartError extends Error {
  constructor(
    /** "cannot_start", or why the permit was refused or lost. */
    readonly code: "cannot_start" | ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const KILL_AFTER_MS = 5_000;
/** How long the processes of a group may take to end after their shell. */
const GROUP_EXIT_GRACE_MS = 500;
/** How often the background processes left by a command are looked at. */
const GROUP_WATCH_MS = 5_000;

/**
 * Starts `command`, a shell command line or an argv, under `permitToken`.
 * Throws a JobStartError when it cannot, and the client's error when the
 * daemon is unreachable; nothing of the command is left running then.
 */
export async function startJobUnderPermit(
  client: LLClient,
  permitToken: string,
  command: string | string[],
  opts: StartJobOpts = {},
): Promise<PermitJob> {
  const info = await permitInfo(client, permitToken);
  if (info && !info.startable) throw notStartable(refusal(info), "the command was not started");

  const recognised = jobOf(command, opts.cwd ?? process.cwd());
  const output = outputOf(opts.stdio, client.stateDirPath());
  let child: ChildProcess;
  try {
    child = await spawnGroup(command, opts.cwd, output?.stdio ?? "inherit", { ...process.env, [JOB_MARK_ENV]: jobMark(permitToken) });
  } catch (err) {
    output?.finish();
    const cause = `cannot start command: ${spawnFailure(err as NodeJS.ErrnoException, opts.cwd)}`;
    if (!info) throw new JobStartError("cannot_start", `${cause}; fix it and run again with the same permit, or release it`);
    // Another call may have started a job under the same token meanwhile: its permit stays.
    if (!(await permitInfo(client, permitToken).catch(() => info))?.startable) throw new JobStartError("cannot_start", cause);
    const released = await release(client, permitToken, "failure", { ...opts.givenUp, unused: true });
    throw new JobStartError("cannot_start", `${cause}; ${whatBecame(released)}`);
  }

  output?.started(child);
  const pid = child.pid!;
  opts.onSpawn?.(pid, output?.path);
  const job: PermitJob = {
    id: `job_${pid}_${Math.random().toString(36).slice(2, 8)}`,
    pid,
    permitToken,
    command: typeof command === "string" ? command : command.join(" "),
    startedAt: Date.now(),
    exited: false,
    exitCode: null,
    output,
    exitPromise: undefined!,
    closed: undefined!,
    refreshHold: () => refreshHold(client, job),
    tellStopping: () => tellStopping(client, permitToken),
  };

  let associated!: (ok: boolean) => void;
  const association = new Promise<boolean>((resolve) => (associated = resolve));
  // Listening before the first await: a command that exits at once must not lose its exit event.
  job.exitPromise = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      job.exited = true;
      job.exitedAt = Date.now();
      const exitCode = (job.exitCode = exitCodeOf(code, signal));
      if (signal) job.signal = signal;
      output?.exited();
      opts.onExit?.(exitCode);
      job.releasePromise = association.then((ok) => (ok ? settlePermit(client, job) : undefined));
      resolve(job.exitCode);
    });
  });
  job.closed = new Promise((resolve) => child.once("close", () => resolve()));

  try {
    const res = await client.request("start_job", { permitToken, pid, pgid: pid, job: recognised });
    job.requestId = res.entry?.requestId;
    job.warning = res.warning;
    associated(true);
  } catch (err) {
    associated(false);
    killProcessGroup(pid, "SIGKILL");
    output?.finish();
    throw notStartable(err as Error, "the command had started and was killed, check what it did before running it again");
  }
  return job;
}

/** See PermitJob.tellStopping. A daemon without the method, or gone, changes nothing to the stop. */
export function tellStopping(client: LLClient, permitToken: string): void {
  client.request("job_stopping", { permitToken }, { spawnDaemon: false }).catch(() => {});
}

/**
 * Terminates the job's process group, SIGKILL following SIGTERM. False when
 * nothing of it runs any more. Throws when only the daemon can tell and it is
 * unreachable.
 */
export async function stopJob(job: PermitJob): Promise<boolean> {
  if (!(await stillRuns(job))) return false;
  if (!job.exited) job.stopRequested = true;
  job.tellStopping();
  killProcessGroup(job.pid, "SIGTERM");
  job.stopping = true;
  setTimeout(() => {
    stillRuns(job).then(
      (runs) => runs && killProcessGroup(job.pid, "SIGKILL"),
      () => {},
    );
  }, KILL_AFTER_MS).unref?.();
  return true;
}

/** Resolves once the job needs this process no more: nothing reads from it any more, its permit released or left to the daemon, and what job_stop ends has ended. */
export async function jobSettled(job: PermitJob): Promise<void> {
  await job.closed;
  await job.releasePromise;
  if (job.stopping) await outlivesShell(job.pid, KILL_AFTER_MS + GROUP_EXIT_GRACE_MS);
}

/**
 * Whether a process of the job runs. Once the command has exited, only a
 * permit still held proves that its group is the job's: an ended group's id
 * may be another's by now.
 */
async function stillRuns(job: PermitJob): Promise<boolean> {
  if (!job.exited) return true;
  await job.releasePromise;
  await job.refreshHold();
  return job.heldByBackground === true && processGroupAlive(job.pid);
}

/** What `job_stop` answers. */
export async function stopJobResult(job: PermitJob): Promise<Record<string, unknown>> {
  const stopping = await stopJob(job);
  return { job_id: job.id, stopping, ...(stopping ? {} : { exit_code: job.exitCode, signal: job.signal, note: "the job had already ended" }) };
}

/** What `job_status` answers. */
export async function jobStatusResult(job: PermitJob): Promise<Record<string, unknown>> {
  await job.refreshHold().catch(() => {});
  return {
    job_id: job.id,
    request_id: job.requestId,
    command: job.command,
    running: !job.exited,
    exit_code: job.exitCode,
    signal: job.signal,
    permit_released: job.permitReleased === true,
    note: job.heldByBackground ? "background processes of the command still run and hold the permit" : undefined,
    output_tail: job.output?.tail() ?? "",
  };
}

/** What the job tools answer for an id they do not know. */
export function unknownJobResult(jobId: string): { error: string } {
  return {
    error:
      `unknown job_id "${jobId}": jobs are known only to the adapter process that started them, and it restarted if this one was valid. ` +
      `The daemon still tracks its permit: find the request_id with status, then sleep on it with wait_for_completion(request_id)`,
  };
}

/** The daemon's view of a permit; undefined from a daemon that does not know the method. */
async function permitInfo(client: LLClient, permitToken: string): Promise<PermitInfoResult | undefined> {
  try {
    return await client.request<PermitInfoResult>("permit_info", { permitToken });
  } catch (err) {
    if (isUnknownMethod(err)) return undefined;
    throw err;
  }
}

function refusal(info: PermitInfoResult): ProtocolError {
  return info.held
    ? new ProtocolError("wrong_state", `permit is ${info.phase}; cannot start`)
    : new ProtocolError("stale_token", "unknown permit token");
}

function notStartable(cause: Error, outcome: string): JobStartError {
  const code = cause instanceof ProtocolError ? cause.code : "internal";
  if (code === "stale_token") {
    return new JobStartError(code, `permit no longer startable (${cause.message}); ${outcome}; acquire again`);
  }
  if (code === "wrong_state") {
    return new JobStartError(
      code,
      `permit already in use (${cause.message}); ${outcome}; wait for the work it covers to finish, or release it if there is none`,
    );
  }
  return new JobStartError(code, `permit not associated (${cause.message}); ${outcome}`);
}

function outputOf(stdio: StartJobOpts["stdio"], stateDir: string): JobOutput | undefined {
  if (stdio === "inherit") return undefined;
  return stdio === "file" ? outputForCaller(stateDir) : captureOutput(stateDir);
}

/** Spawns `command` as the leader of its own process group; rejects when it did not start. */
function spawnGroup(command: string | string[], cwd: string | undefined, stdio: StdioOptions, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  if (isWindows()) return spawnOnWindows(command, cwd, stdio, env);
  return new Promise((resolve, reject) => {
    const opts = { cwd, env, detached: true, stdio };
    const child = typeof command === "string" ? spawn(command, { ...opts, shell: true }) : spawn(command[0], command.slice(1), opts);
    child.on("error", reject);
    if (child.pid !== undefined) resolve(child);
  });
}

/**
 * Windows has no process groups: the process that stands for the job is the
 * launcher of the command, or the command itself, which a guard follows, when
 * it writes to the terminal of its caller. See windows-launcher.ts.
 */
async function spawnOnWindows(command: string | string[], cwd: string | undefined, stdio: StdioOptions, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const launch = typeof command === "string" ? command : windowsCommand(command, cwd);
  const inTerminal = stdio === "inherit" && [process.stdin, process.stdout, process.stderr].some((stream) => stream.isTTY);
  const streams = inTerminal ? ["ignore" as const, "ignore" as const, "ignore" as const] : Array.isArray(stdio) ? stdio : [stdio, stdio, stdio];
  const launcher = spawn(process.execPath, LAUNCHER_ARGS, { cwd, env: launcherEnv(env), detached: true, stdio: [...streams, "ipc"] });
  const tell = (order: LauncherOrder) => launcher.send(order, () => {});
  await launcherAnswer(launcher);
  if (inTerminal) {
    const since = Date.now();
    try {
      const child = await spawnInTerminal(launch, cwd, env);
      child.once("exit", () => launcher.kill());
      tell({ guard: { pid: child.pid!, since } });
      return child;
    } catch (err) {
      launcher.kill();
      throw err;
    }
  }
  tell({ launch, env });
  const answer = await launcherAnswer(launcher);
  tell("read");
  if (typeof answer === "object") throw Object.assign(new Error(answer.failed.message), { code: answer.failed.code });
  return launcher;
}

function launcherAnswer(launcher: ChildProcess): Promise<LauncherAnswer> {
  return new Promise((resolve, reject) => {
    launcher.on("error", reject);
    launcher.once("exit", (code) => reject(new Error(`the launcher of the command ended with code ${code}`)));
    launcher.once("message", (answer) => resolve(answer as LauncherAnswer));
  });
}

/** Resolves in the same turn as the start, before anything can end this process. */
function spawnInTerminal(launch: string | WindowsCommand, cwd: string | undefined, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const opts = { cwd, env, stdio: "inherit" as const };
    const child =
      typeof launch === "string"
        ? spawn(launch, { ...opts, shell: true })
        : spawn(launch.file, launch.args, { ...opts, windowsVerbatimArguments: launch.windowsVerbatimArguments });
    child.on("error", reject);
    if (child.pid !== undefined) resolve(child);
  });
}

function spawnFailure(err: NodeJS.ErrnoException, cwd: string | undefined): string {
  if (cwd !== undefined && !isUsableDirectory(cwd)) {
    return `${err.code ?? err.message}, the working directory "${cwd}" does not exist or cannot be entered`;
  }
  return err.message;
}

function isUsableDirectory(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A death by signal is 128 + the signal's number, as shells report it. */
function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  return code ?? 128 + (signal ? osConstants.signals[signal] : 0);
}

async function settlePermit(client: LLClient, job: PermitJob): Promise<void> {
  if (await outlivesShell(job.pid)) {
    job.heldByBackground = true;
    finishWithGroup(job);
    if (job.exitCode !== null) await client.request("command_exited", { permitToken: job.permitToken, exitCode: job.exitCode }, { spawnDaemon: false, timeoutMs: 2_000 }).catch(() => {});
    return;
  }
  job.output?.finish();
  const released = await release(client, job.permitToken, job.exitCode === 0 ? "success" : "failure", { exitCode: job.exitCode ?? undefined });
  job.releaseError = released instanceof Error ? released : undefined;
  job.permitReleased = job.releaseError === undefined;
}

/** Finishes the output once the background processes of the job have ended, whoever then holds its permit. */
function finishWithGroup({ pid, output }: PermitJob): void {
  if (!output) return;
  const watch = setInterval(() => {
    if (processGroupAlive(pid)) return;
    clearInterval(watch);
    output.finish();
  }, GROUP_WATCH_MS);
  watch.unref?.();
}

/** Notes that the daemon has released the permit left to it, when it has. */
async function refreshHold(client: LLClient, job: PermitJob): Promise<void> {
  if (!job.heldByBackground) return;
  const { pools } = await client.request<StatusResult>("status");
  if (pools.some((pool) => pool.holders.some((holder) => holder.requestId === job.requestId))) return;
  job.heldByBackground = false;
  job.permitReleased = true;
}

async function outlivesShell(pgid: number, graceMs = GROUP_EXIT_GRACE_MS): Promise<boolean> {
  const deadline = Date.now() + graceMs;
  while (processGroupAlive(pgid)) {
    if (Date.now() >= deadline) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** What became of the permit of a command that cannot start. */
function whatBecame(released: ReleaseResult | Error | undefined): string {
  if (released instanceof Error) return `the permit could not be released (${released.message})`;
  const state = released?.entry?.state;
  if (state === "held" || state === "offered") return "its request stays, as another call asked for it";
  return "the permit was released, acquire again once it is fixed";
}

/** Releases the permit; a token the daemon no longer holds is a release already done. */
async function release(
  client: LLClient,
  permitToken: string,
  outcome: "success" | "failure",
  how: Pick<ReleaseParams, "givenUp" | "session" | "unused" | "exitCode"> = {},
): Promise<ReleaseResult | Error | undefined> {
  try {
    return await client.request<ReleaseResult>("release", { permitToken, outcome, ...how });
  } catch (err) {
    return err instanceof ProtocolError && err.code === "stale_token" ? undefined : (err as Error);
  }
}
