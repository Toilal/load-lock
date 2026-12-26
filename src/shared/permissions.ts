/**
 * Who may reach the daemon and its state (POSIX; Windows profiles have their
 * own ACLs): directories 0700, files and sockets 0600, whatever the umask.
 * LOAD_LOCK_SOCKET_MODE=0660 opens the sandbox socket, and nothing else, to the group.
 */
import { chmodSync, lstatSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isWindows, resolveStateDir } from "./transport.js";

export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIR_MODE = 0o700;
/** Lets the group go through to the sandbox socket without listing the directory. */
const SHARED_DIR_MODE = 0o710;

const STATE_FILE =
  /^(?:(?:config|journal|daemon|runtimes|learnt)\.json(?:\.corrupt)?|\.(?:config|journal|daemon|runtimes|learnt)\.json\.tmp-\d+|daemon\.lock(?:\..+)?|daemon\.log(?:\.1)?)$/;

/** Mode of the sandbox socket. The main one is the user's alone: what it carries is trusted. */
export function sandboxSocketMode(raw = process.env.LOAD_LOCK_SOCKET_MODE): { mode: number; problem?: string } {
  if (raw === "0660") return { mode: 0o660 };
  if (raw === undefined || raw === "" || raw === "0600") return { mode: 0o600 };
  return { mode: 0o600, problem: `LOAD_LOCK_SOCKET_MODE is "${raw}", neither 0600 nor 0660; the sandbox socket is 0600` };
}

/** Mode of the directories that lead to the sandbox socket. */
export function socketDirMode(): number {
  return sandboxSocketMode().mode === 0o660 ? SHARED_DIR_MODE : PRIVATE_DIR_MODE;
}

/** Sets the permission bits of `path`, keeping its setgid bit. Gives the problem when it cannot. */
export function setMode(path: string, mode: number): string | undefined {
  if (isWindows()) return undefined;
  try {
    const current = statSync(path).mode & 0o7777;
    const wanted = (current & 0o7000) | mode;
    if (current !== wanted) chmodSync(path, wanted);
    return undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? undefined : `cannot set the permissions of ${path} to 0${mode.toString(8)} (${code})`;
  }
}

/** Creates the state dir when missing; one that exists is left as it is, and its parents follow the umask. */
export function createStateDir(dir: string): void {
  const mode = socketDirMode();
  mkdirSync(dirname(resolve(dir)), { recursive: true });
  if (mkdirSync(dir, { recursive: true, mode }) !== undefined) setMode(dir, mode);
}

/**
 * Restricts what a state dir already holds, and the directory itself at its
 * default location: one the user chose may serve other purposes. Gives the
 * problems met.
 */
export function restrictStateDir(dir: string): string[] {
  if (isWindows()) return [];
  const problems: (string | undefined)[] = [];
  if (isDefaultStateDir(dir)) problems.push(setMode(dir, socketDirMode()));
  try {
    for (const name of readdirSync(dir)) if (STATE_FILE.test(name)) problems.push(restrictFile(join(dir, name)));
  } catch (err) {
    problems.push(`cannot check the permissions of the files of ${dir} (${(err as NodeJS.ErrnoException).code})`);
  }
  return problems.filter((problem) => problem !== undefined);
}

function isDefaultStateDir(dir: string): boolean {
  try {
    return resolve(dir) === resolve(resolveStateDir(process.platform, { ...process.env, LOAD_LOCK_STATE_DIR: undefined }));
  } catch {
    // A user without a home has no default location.
    return false;
  }
}

function restrictFile(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || (stat.mode & 0o777 & ~PRIVATE_FILE_MODE) === 0) return undefined;
  return setMode(path, PRIVATE_FILE_MODE);
}
