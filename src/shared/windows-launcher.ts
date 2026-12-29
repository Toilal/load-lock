/**
 * The process that stands for a job on Windows: it runs the command and exits
 * with its code. It outlives its parent, as only a process does that Node did
 * not start as an ordinary child, in one of two ways:
 *
 * - detached. It has no console then, and each console program started by a
 *   command without one opens a window of its own and writes there: so the
 *   command gets a hidden console, which the programs that it starts share.
 * - in a terminal, whose console the command is to share: behind a `cmd.exe`,
 *   which alone ends with the parent.
 *
 * It runs from memory: the files of this copy may be gone while a session
 * still runs it. It talks with its parent over a named pipe, as `cmd.exe` does
 * not pass the IPC channel of Node on. A parent that goes before it has read
 * that the command started tracks nothing: the command is ended.
 */
import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";

import type { WindowsCommand } from "./windows-command.js";

type Order = { launch: string | WindowsCommand; cwd: string; env: NodeJS.ProcessEnv; hidden: boolean } | "read";
type Answer = { token: string; pid: number } | "started" | { failed: { message: string; code?: string } };

/** A message as one line. readline also ends one at the two separators of Unicode, which JSON leaves as they are. */
function lineOf(message: Order | Answer): string {
  return `${JSON.stringify(message).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`)}\n`;
}

/** Runs in the launcher, from its source: it can use nothing of this module but what it is given. */
function launcher({ pipe, token }: { pipe: string; token: string }, line: typeof lineOf): void {
  const { spawn } = require("node:child_process") as typeof import("node:child_process");
  const { connect } = require("node:net") as typeof import("node:net");
  const { createInterface } = require("node:readline") as typeof import("node:readline");
  let command: ChildProcess | undefined;
  let read = false;
  let exitCode: number | undefined;

  const parent = connect(pipe);
  const answer = (message: Answer) => parent.write(line(message));
  const cannotStart = (err: NodeJS.ErrnoException) => {
    exitCode = 127;
    answer({ failed: { message: err.message, code: err.code } });
  };
  const start = ({ launch, cwd, env, hidden }: Exclude<Order, "read">) => {
    const options = { stdio: "inherit", cwd, env } as const;
    command =
      typeof launch === "string"
        ? spawn(launch, { ...options, shell: true, windowsHide: hidden })
        : spawn(launch.file, launch.args, { ...options, windowsHide: hidden && !launch.graphical, windowsVerbatimArguments: launch.windowsVerbatimArguments });
    command.once("spawn", () => answer("started"));
    command.once("error", cannotStart);
    command.once("exit", (code) => {
      exitCode = code ?? 1;
      if (read) process.exit(exitCode);
    });
  };

  // Ctrl+C is for the command, which shares the console.
  for (const signal of ["SIGINT", "SIGBREAK"] as const) process.on(signal, () => {});
  createInterface({ input: parent }).on("line", (received) => {
    const order = JSON.parse(received) as Order;
    if (order === "read") {
      read = true;
      parent.destroy();
      return;
    }
    try {
      start(order);
    } catch (err) {
      // Node throws some failures, as that of a file that is no program.
      cannotStart(err as NodeJS.ErrnoException);
    }
  });
  parent.on("error", () => {});
  parent.once("close", () => {
    if (exitCode !== undefined) process.exit(exitCode);
    if (read) return;
    if (command?.pid === undefined) process.exit(1);
    const kill = spawn("taskkill", ["/PID", String(command.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    for (const event of ["error", "exit"]) kill.once(event, () => process.exit(1));
  });
  answer({ token, pid: process.pid });
}

const SOURCE_ENV = "LOAD_LOCK_LAUNCHER";
/** Without double quotes, for cmd.exe. Bun hides `require` from eval(). */
const RUN_SOURCE = `new Function('require', process.env.${SOURCE_ENV})(require)`;

export interface Launched {
  /** Exits when the launcher does, with its code. */
  child: ChildProcess;
  /** The launcher. */
  pid: number;
}

/** Runs `launch` under a launcher, in the terminal of this process when `inTerminal`. Rejects when it did not start. */
export async function launchOnWindows(
  launch: string | WindowsCommand,
  { cwd, env, stdio, inTerminal }: { cwd?: string; env: NodeJS.ProcessEnv; stdio: StdioOptions; inTerminal: boolean },
): Promise<Launched> {
  const [pipe, token] = [`\\\\.\\pipe\\load-lock-job-${randomBytes(16).toString("hex")}`, randomBytes(16).toString("hex")];
  const server = createServer();
  server.listen(pipe);
  await once(server, "listening");
  try {
    const options = {
      // Not that of the command: cmd.exe leaves a network directory for another.
      cwd: dirname(process.execPath),
      stdio,
      env: {
        ...env,
        NODE_OPTIONS: undefined,
        // The OpenCode plugin runs in a program made with Bun, which runs a script only when told to be Bun.
        BUN_BE_BUN: "1",
        [SOURCE_ENV]: `(${launcher.toString()})(${JSON.stringify({ pipe, token })}, ${lineOf.toString()})`,
        LOAD_LOCK_NODE: process.execPath,
      },
    };
    const child = inTerminal
      ? spawn(env.ComSpec || "cmd.exe", ["/v:OFF", "/d", "/s", "/c", `""%LOAD_LOCK_NODE%" -e "${RUN_SOURCE}""`], { ...options, windowsVerbatimArguments: true })
      : spawn(process.execPath, ["-e", RUN_SOURCE], { ...options, detached: true });
    const failure = new Promise<never>((_, reject) => {
      child.on("error", reject);
      child.once("exit", (code) => reject(new Error(`the launcher of the command ended with code ${code}`)));
    });
    // Once it has started nobody waits for its failure any more.
    failure.catch(() => {});
    return await Promise.race([failure, talk(launch)]);
    async function talk(launch: string | WindowsCommand): Promise<Launched> {
      const { socket, answers, pid } = await greeted();
      const tell = (order: Order) => socket.write(lineOf(order));
      tell({ launch, cwd: resolve(cwd ?? ""), env, hidden: !inTerminal });
      const answer = JSON.parse((await answers.next()).value as string) as Answer;
      tell("read");
      if (typeof answer === "object" && "failed" in answer) throw Object.assign(new Error(answer.failed.message), { code: answer.failed.code });
      return { child, pid };
    }
  } finally {
    server.close();
  }

  /** The connection of the launcher: any other that finds the pipe is given nothing. */
  function greeted(): Promise<{ socket: Socket; answers: AsyncIterator<string>; pid: number }> {
    return new Promise((resolve) =>
      server.on("connection", async (socket) => {
        socket.on("error", () => {});
        const answers = createInterface({ input: socket })[Symbol.asyncIterator]();
        const { value, done } = await answers.next();
        const greeting = done ? undefined : parsed(value);
        if (greeting?.token === token) resolve({ socket, answers, pid: greeting.pid });
        else socket.destroy();
      }),
    );
  }
}

function parsed(line: string): { token?: string; pid: number } | undefined {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}
