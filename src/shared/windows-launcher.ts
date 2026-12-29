/**
 * Runs one job on Windows, and exits with its code. Started detached, it
 * outlives the process that asked for the job, but has no console: each
 * console program started by a command without one opens a window of its own
 * and writes there. So it gives the command a hidden console, which the
 * programs that the command starts share.
 *
 * Tells its parent over IPC whether the command started, then waits for it to
 * have read so: the exit of a short command must not come first.
 */
import { spawn } from "node:child_process";

import type { WindowsCommand } from "./windows-command.js";

export type Launch = string | WindowsCommand;
export type LaunchReport = { started: true } | { failed: { message: string; code?: string } };

const launch = JSON.parse(process.argv[2]) as Launch;
const options = { stdio: "inherit", windowsHide: true } as const;
const toldParent = new Promise<void>((resolve) => (process.connected ? process.once("disconnect", resolve) : resolve()));
process.once("message", () => process.disconnect());
const report = (message: LaunchReport) => process.connected && process.send!(message, undefined, undefined, () => {});

const cannotStart = async (err: NodeJS.ErrnoException): Promise<void> => {
  report({ failed: { message: err.message, code: err.code } });
  await toldParent;
  process.exit(127);
};

try {
  const child =
    typeof launch === "string"
      ? spawn(launch, { ...options, shell: true })
      : spawn(launch.file, launch.args, { ...options, windowsVerbatimArguments: launch.windowsVerbatimArguments });
  child.once("spawn", () => report({ started: true }));
  child.once("error", cannotStart);
  child.once("exit", async (code) => {
    await toldParent;
    process.exit(code ?? 1);
  });
} catch (err) {
  // Node throws some failures, as that of a file that is no program.
  void cannotStart(err as NodeJS.ErrnoException);
}
