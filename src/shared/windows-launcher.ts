/**
 * The process that a job of Windows needs beside it, run from memory: the
 * files of this copy may be gone while a session still runs it.
 *
 * Started detached, it outlives its parent but has no console. It serves one
 * of two ways, once its parent has read that it is ready:
 *
 * - `launch`: it runs the command and exits with its code, its pid being that
 *   of the job. Each console program started by a command without a console
 *   opens a window of its own and writes there, so the command gets a hidden
 *   one, which the programs that it starts share. A parent that goes before it
 *   has read that the command started tracks nothing: the command is ended.
 * - `guard`: the command shares the terminal of the parent. Windows ends it
 *   with the parent, but not the programs that it started: the guard does.
 */
import type { WindowsCommand } from "./windows-command.js";

export type LauncherOrder =
  | { launch: string | WindowsCommand; env: NodeJS.ProcessEnv }
  /** The command, and when it started at the earliest: the pid of its parent may have been that of a parent long gone. */
  | { guard: { pid: number; since: number } }
  /** The answer to `launch` was read. */
  | "read";
export type LauncherAnswer = "ready" | "started" | { failed: { message: string; code?: string } };

/** Runs in the launcher, from its source: it can use nothing of this module. */
function launcher(): void {
  const { spawn } = require("node:child_process") as typeof import("node:child_process");
  let command: import("node:child_process").ChildProcess | undefined;
  let guarded: { pid: number; since: number } | undefined;
  let read = false;
  let exitCode: number | undefined;

  const answer = (message: LauncherAnswer) => process.connected && process.send!(message, undefined, undefined, () => {});
  const runThenExit = (file: string, args: string[]) => {
    const child = spawn(file, args, { stdio: "ignore", windowsHide: true });
    child.once("error", () => process.exit(1));
    child.once("exit", () => process.exit(1));
  };
  const cannotStart = (err: NodeJS.ErrnoException) => {
    exitCode = 127;
    answer({ failed: { message: err.message, code: err.code } });
  };
  const start = (launch: string | WindowsCommand, env: NodeJS.ProcessEnv) => {
    const options = { stdio: "inherit", env } as const;
    command =
      typeof launch === "string"
        ? spawn(launch, { ...options, shell: true, windowsHide: true })
        : spawn(launch.file, launch.args, { ...options, windowsHide: !launch.graphical, windowsVerbatimArguments: launch.windowsVerbatimArguments });
    command.once("spawn", () => answer("started"));
    command.once("error", cannotStart);
    command.once("exit", (code) => {
      exitCode = code ?? 1;
      if (read) process.exit(exitCode);
    });
  };

  process.on("message", (order: LauncherOrder) => {
    if (order === "read") {
      read = true;
      // Closed from this side: closed from its own, the parent would never see the "close" of this process.
      process.disconnect();
    } else if ("guard" in order) {
      guarded = order.guard;
    } else {
      try {
        start(order.launch, order.env);
      } catch (err) {
        // Node throws some failures, as that of a file that is no program.
        cannotStart(err as NodeJS.ErrnoException);
      }
    }
  });
  process.once("disconnect", () => {
    if (read) {
      if (exitCode !== undefined) process.exit(exitCode);
    } else if (guarded) {
      const started = `[DateTimeOffset]::FromUnixTimeMilliseconds(${guarded.since}).LocalDateTime`;
      const orphans = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${guarded.pid}' | Where-Object { $_.CreationDate -ge ${started} }`;
      runThenExit(`${process.env.SystemRoot || "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `${orphans} | ForEach-Object { taskkill /PID $_.ProcessId /T /F }`,
      ]);
    } else if (command?.pid !== undefined && exitCode === undefined) {
      runThenExit("taskkill", ["/PID", String(command.pid), "/T", "/F"]);
    } else {
      process.exit(1);
    }
  });
  answer("ready");
}

export const LAUNCHER_ARGS = ["-e", `(${launcher.toString()})()`];

/** The OpenCode plugin runs in a program made with Bun, which runs a script only when told to be Bun. The command never sees these. */
export const launcherEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, NODE_OPTIONS: undefined, BUN_BE_BUN: "1" });
