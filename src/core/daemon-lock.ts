/**
 * `daemon.lock` in the state dir: held by the one daemon that serves it, from
 * before it touches a socket or a state file until it has stopped.
 *
 * Node has no file locks, so a crash leaves the file behind. Its holder is
 * recognised as gone by its process; the lock is then moved aside and read
 * again, since another daemon may have replaced it in between.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ProtocolError } from "../shared/protocol.js";
import { isJsonObject } from "../shared/validate.js";
import { rawHello } from "../shared/raw-hello.js";

/** How long to retry when others create, move or remove the lock at the same time. */
const TAKE_TIMEOUT_MS = 5_000;
/** A lock is created, then written: its content may be missing for that long. */
const WRITE_GRACE_MS = 1_000;
/** Without a start time to compare, a live pid proves a holder only while it may still be starting. */
const START_GRACE_MS = 15_000;

const HELLO_TIMEOUT_MS = 1_000;

export interface Holder {
  id: string;
  pid: number;
  /** As processStartTime() gives it; absent where the platform has none. */
  startTime?: string;
  socket: string;
}

export interface LockOptions {
  socket: string;
  startTime: string | undefined;
  isAlive: (pid: number, startTime?: string) => boolean;
}

const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code;

export function lockPath(stateDir: string): string {
  return join(stateDir, "daemon.lock");
}

function parseHolder(text: string): Holder | null {
  try {
    const raw: unknown = JSON.parse(text);
    return isJsonObject(raw) && typeof raw.id === "string" && typeof raw.pid === "number" && typeof raw.socket === "string"
      ? (raw as unknown as Holder)
      : null;
  } catch {
    return null;
  }
}

/** The daemon named by the state dir's lock, which may be gone. */
export function lockHolder(stateDir: string): Holder | null {
  try {
    return parseHolder(readFileSync(lockPath(stateDir), "utf8"));
  } catch {
    return null;
  }
}

/** False when there is a lock already. */
function createLock(path: string, content: string): boolean {
  try {
    writeFileSync(path, content, { flag: "wx" });
    return true;
  } catch (err) {
    if (codeOf(err) === "EEXIST") return false;
    // An empty lock would be in the way of the next start.
    if (codeOf(err) === "ENOSPC" || codeOf(err) === "EDQUOT") rmSync(path, { force: true });
    throw err;
  }
}

/** A time in the future, left by a clock set back, counts as that long ago. */
function readLock(path: string): { text: string; ageMs: number } | null {
  try {
    return { text: readFileSync(path, "utf8"), ageMs: Math.abs(Date.now() - statSync(path).mtimeMs) };
  } catch (err) {
    if (codeOf(err) === "ENOENT") return null;
    throw err;
  }
}

async function isHeldBy(holder: Holder, ageMs: number, isAlive: LockOptions["isAlive"]): Promise<boolean> {
  // Its own answer also covers a holder whose pid is not visible here (another PID namespace).
  if ((await rawHello(holder.socket, HELLO_TIMEOUT_MS))?.pid === holder.pid) return true;
  if (!isAlive(holder.pid, holder.startTime)) return false;
  return holder.startTime !== undefined || ageMs < START_GRACE_MS;
}

/** Removes the lock `stale` unless another one took its place. */
function removeStale(path: string, stale: string, aside: string): void {
  renameSync(path, aside);
  // Put back over a lock created meanwhile: the one moved may be of a daemon already serving.
  if (readFileSync(aside, "utf8") !== stale) renameSync(aside, path);
  else rmSync(aside, { force: true });
}

export class DaemonLock {
  private released = false;

  private constructor(
    private readonly path: string,
    private readonly id: string,
    private readonly content: string,
  ) {}

  /** Throws `denied`, with the holder's socket in `details`, when a daemon holds the lock. */
  static async take(stateDir: string, { socket, startTime, isAlive }: LockOptions): Promise<DaemonLock> {
    const path = lockPath(stateDir);
    const id = randomUUID();
    const content = JSON.stringify({ id, pid: process.pid, startTime, socket } satisfies Holder) + "\n";
    const deadline = Date.now() + TAKE_TIMEOUT_MS;
    for (;;) {
      if (createLock(path, content)) return new DaemonLock(path, id, content);
      const found = readLock(path);
      if (found) {
        const holder = parseHolder(found.text);
        if (holder && (await isHeldBy(holder, found.ageMs, isAlive))) {
          throw new ProtocolError("denied", `daemon pid ${holder.pid} already serves ${stateDir} on ${holder.socket}`, { socket: holder.socket });
        }
        if (holder || found.ageMs > WRITE_GRACE_MS) {
          try {
            removeStale(path, found.text, `${path}.${id}`);
            continue;
          } catch (err) {
            // ENOENT: another daemon removed it first.
            if (codeOf(err) !== "ENOENT" && Date.now() >= deadline) throw err;
          }
        }
      }
      if (Date.now() >= deadline) throw new ProtocolError("denied", `${path} keeps changing hands`);
      await delay(20);
    }
  }

  /**
   * False once another daemon holds the lock. A lock that disappeared is
   * created again, and one that cannot be read is no proof of another holder.
   */
  isHeld(): boolean {
    if (this.released) return false;
    try {
      const found = readLock(this.path);
      if (!found) return createLock(this.path, this.content) || this.isHeldNow();
      return this.isHeldNow(found.text);
    } catch {
      return true;
    }
  }

  private isHeldNow(text = readLock(this.path)?.text ?? ""): boolean {
    const holder = parseHolder(text);
    return holder === null || holder.id === this.id;
  }

  release(): void {
    if (this.released) return;
    const held = this.isHeld();
    this.released = true;
    if (held) rmSync(this.path, { force: true });
  }
}
