/**
 * Where the output of a job goes: a file of `<state dir>/jobs`, so that the job
 * needs no reader and goes on when the process that started it dies; pipes
 * where no file can be made, as in a sandbox.
 */
import { createHash, randomBytes } from "node:crypto";
import type { ChildProcess, StdioOptions } from "node:child_process";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, renameSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, setMode } from "./permissions.js";
import { isWindows, processGroupAlive } from "./transport.js";

export interface JobOutput {
  stdio: StdioOptions;
  /** The file it goes to, if any. */
  readonly path?: string;
  /** Called once the command runs. */
  started(child: ChildProcess): void;
  /** The end of what the job wrote. */
  tail(): string;
  /** The command has exited: this process, when it exits, leaves nothing of its output behind. */
  exited(): void;
  /** Nothing of the job writes any more: only its tail is kept. */
  finish(): void;
}

export function captureOutput(stateDir: string): JobOutput {
  try {
    return new FileOutput(jobsDir(stateDir));
  } catch {
    return new PipeOutput();
  }
}

/** A file that the caller of this process reads and removes, once the command runs; undefined when none can be made. */
export function outputForCaller(stateDir: string): JobOutput | undefined {
  try {
    return new FileOutput(jobsDir(stateDir), true);
  } catch {
    return undefined;
  }
}

const TAIL_BYTES = 16 * 1024;
const LEFT_AFTER_MS = 24 * 3600_000;
/** `job_<pid of the command>_<where that pid means something>_<random>.log` */
const STARTED_FILE = /^job_([1-9]\d{0,9})_([0-9a-f]{8})_[0-9a-f]{12}\.log$/;

/** Only beside the files of a daemon: a sandbox may hide them behind an empty directory kept in memory. */
function jobsDir(stateDir: string): string {
  if (!existsSync(join(stateDir, "daemon.json"))) throw new Error(`${stateDir} is not the state dir of a daemon`);
  const dir = join(stateDir, "jobs");
  try {
    mkdirSync(dir, { mode: PRIVATE_DIR_MODE });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  const problem = setMode(dir, PRIVATE_DIR_MODE);
  if (problem) throw new Error(problem);
  return dir;
}

/** The files to remove when this process exits. */
const exitedOutputs = new Set<FileOutput>();
let removesAtExit = false;

class FileOutput implements JobOutput {
  readonly stdio: StdioOptions;
  private readonly fd: number;
  path: string;
  private kept?: string;
  private leftToCaller = false;

  constructor(
    private readonly dir: string,
    private readonly forCaller = false,
  ) {
    removeLeftFiles(dir);
    this.path = join(dir, `starting_${randomBytes(6).toString("hex")}.log`);
    this.fd = openSync(this.path, "ax+", PRIVATE_FILE_MODE);
    this.stdio = ["ignore", this.fd, this.fd];
  }

  started(child: ChildProcess): void {
    this.leftToCaller = this.forCaller;
    const named = join(this.dir, `job_${child.pid}_${pidScope()}_${randomBytes(6).toString("hex")}.log`);
    try {
      renameSync(this.path, named);
      this.path = named;
    } catch {
      /* it keeps its first name, which this process alone removes */
    }
  }

  tail(): string {
    return this.kept ?? this.read();
  }

  exited(): void {
    if (this.kept !== undefined || this.leftToCaller) return;
    if (!removesAtExit) process.on("exit", () => exitedOutputs.forEach((output) => output.remove()));
    removesAtExit = true;
    exitedOutputs.add(this);
  }

  finish(): void {
    if (this.kept !== undefined) return;
    this.kept = this.read();
    try {
      closeSync(this.fd);
    } catch {
      /* what it could not write is lost: the permit is still to be released */
    }
    if (!this.leftToCaller) this.remove();
  }

  private remove(): void {
    try {
      rmSync(this.path, { force: true });
      exitedOutputs.delete(this);
    } catch {
      /* tried again when this process exits, then by a later job */
    }
  }

  private read(): string {
    try {
      const { size } = fstatSync(this.fd);
      const start = Math.max(0, size - TAIL_BYTES);
      const buffer = Buffer.alloc(size - start);
      const bytes = buffer.subarray(0, readSync(this.fd, buffer, 0, buffer.length, start));
      return new StringDecoder("utf8").write(start > 0 ? fromCharacterStart(bytes) : bytes);
    } catch {
      return "";
    }
  }
}

/** Without the end of a character whose start was left out. */
function fromCharacterStart(bytes: Buffer): Buffer {
  let from = 0;
  while (from < 3 && (bytes[from] & 0xc0) === 0x80) from++;
  return bytes.subarray(from);
}

/** Removes what killed processes left: no job of theirs runs, and nothing was written for a day. */
function removeLeftFiles(dir: string): void {
  for (const name of readdirSync(dir)) {
    const [, pid, scope] = STARTED_FILE.exec(name) ?? [];
    if (scope !== pidScope()) continue;
    const path = join(dir, name);
    try {
      const stat = lstatSync(path);
      if (stat.isFile() && Date.now() - stat.mtimeMs > LEFT_AFTER_MS && !jobAlive(Number(pid))) rmSync(path);
    } catch {
      /* removed meanwhile, or not ours to remove */
    }
  }
}

function jobAlive(pid: number): boolean {
  if (!isWindows()) return processGroupAlive(pid);
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Tells apart the hosts and the containers that share a state dir: the pids of one mean nothing in another. */
function pidScope(): string {
  let namespace = "";
  try {
    namespace = readlinkSync("/proc/self/ns/pid");
  } catch {
    /* Linux only */
  }
  return createHash("sha256").update(`${hostname()} ${namespace}`).digest("hex").slice(0, 8);
}

const PIPE_CHUNKS = 200;
const PIPE_TAIL_CHUNKS = 20;

class PipeOutput implements JobOutput {
  readonly stdio: StdioOptions = ["ignore", "pipe", "pipe"];
  private readonly chunks: string[] = [];

  started(child: ChildProcess): void {
    const push = (chunk: string) => {
      this.chunks.push(chunk);
      if (this.chunks.length > PIPE_CHUNKS) this.chunks.shift();
    };
    child.stdout?.setEncoding("utf8").on("data", push);
    child.stderr?.setEncoding("utf8").on("data", push);
  }

  tail(): string {
    return this.chunks.slice(-PIPE_TAIL_CHUNKS).join("");
  }

  exited(): void {}

  finish(): void {}
}
