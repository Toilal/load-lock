/** `attach_pid` as every TypeScript surface calls it. */
import { callingShell, harnessGroup, holdsCaller, holdsHarness, processGroup, sharesPidsWith } from "./identity.js";
import type { AttachPidResult, HelloResult, JobIdentity } from "./protocol.js";

/**
 * Ties a running process to a claimed permit. `outliving` are the process
 * groups that live longer than the job: a job started without job control is
 * in the group of what launched it, and a permit tied to that group would
 * never be released. An undefined one could not be read: the daemon is then
 * told of none, and tracks the pid alone.
 */
export async function attachPid(
  client: { request(method: string, params: Record<string, unknown>): Promise<any> },
  permitToken: string,
  pid: number,
  outliving: (number | undefined)[],
  job?: JobIdentity,
  holds = holdsCaller(pid),
): Promise<AttachPidResult & Record<string, unknown>> {
  const known = outliving.filter((pgid) => pgid !== undefined);
  const ignorePgids = known.length === outliving.length ? known : undefined;
  const res: AttachPidResult & Record<string, unknown> = await client.request("attach_pid", { permitToken, pid, ignorePgids, holdsCaller: holds, job });
  if (res.tracks) return res;
  return { ...res, tracks: "pid", note: "The running daemon is an older version: it tracks this pid only, and the permit is released when it exits, even if its children still run." };
}

export class NoShellError extends Error {}

/** Ties the shell that runs this command to a permit: `load-lock attach-pid --permit <token> && <command>`. */
export async function attachCallingShell(client: Parameters<typeof attachPid>[0], permitToken: string, job?: JobIdentity): ReturnType<typeof attachPid> {
  const daemon: HelloResult = await client.request("hello", {});
  if (!sharesPidsWith(daemon.pid)) {
    throw new NoShellError("the daemon does not see the processes of this shell, as from a sandbox or a container; start the work with run_with_permit where that tool is served outside of it, else call mark-started before the command and release after it");
  }
  const shell = callingShell();
  if (shell === undefined) throw new NoShellError("the shell that runs this command cannot be told; give the process with --pid");
  // A shell with job control, as at a prompt, gives each command a group of its own.
  if (processGroup(process.pid) !== processGroup(shell)) {
    throw new NoShellError("this shell stays open after the work, as one at a prompt does, and would hold the permit until it is closed; use load-lock run --permit <token> -- <command>");
  }
  return attachPid(client, permitToken, shell, [harnessGroup()], job, holdsHarness(shell));
}
