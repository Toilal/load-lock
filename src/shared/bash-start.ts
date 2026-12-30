/**
 * Whether an agent of Claude Code can start its heavy work with its `Bash` tool: the permission rules and the hooks of
 * its user see the commands of that tool, not those of `run_with_permit`.
 */
import { HARNESS_SESSION_ENV } from "./identity.js";
import { inLocalBinDir, installOf, pathBinCandidates } from "./installs.js";
import { isWindows } from "./transport.js";
import { compareVersions, packageVersion } from "./version.js";

/** Claude Code judges each command of a line, but not one behind a wrapper such as `load-lock run`: a rule that forbids it would not apply. */
export const BASH_START = "load-lock attach-pid --permit <permit-token> && <command>";

/** The `load-lock` that `Bash` finds knows the command above; not on Windows, where the shell that calls it cannot be told. */
export function bashFindsCli(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, ownVersion = packageVersion()): boolean {
  if (isWindows(platform)) return false;
  const bin = pathBinCandidates(platform, env).find((each) => !inLocalBinDir(each));
  const version = bin === undefined ? undefined : installOf(bin, platform)?.version;
  return typeof version === "string" && compareVersions(version, ownVersion) >= 0;
}

/** The same, for a process that the session of a harness started: false in another one than Claude Code. */
export function startsInBash(env: NodeJS.ProcessEnv = process.env): boolean {
  return HARNESS_SESSION_ENV.find((each) => env[each.env]?.trim())?.harness === "claude-code" && bashFindsCli(env);
}
