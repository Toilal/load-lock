/**
 * `daemon.log` in the state dir: one line per incident (start, stop, damaged
 * state, failed write), never one per request, and no token.
 */
import { appendFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_FILE_MODE } from "../shared/permissions.js";

/** Size at which the log becomes `daemon.log.1`, replacing the previous one. */
export const LOG_MAX_BYTES = 1024 * 1024;

export function openLog(stateDir: string): (message: string) => void {
  const path = join(stateDir, "daemon.log");
  return (message) => {
    try {
      if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= LOG_MAX_BYTES) renameSync(path, `${path}.1`);
      appendFileSync(path, `${new Date().toISOString()} [${process.pid}] ${message.replace(/\s+/g, " ")}\n`, { mode: PRIVATE_FILE_MODE });
    } catch {
      /* a full disk must not stop the daemon; `status` still reports the failure */
    }
  };
}
