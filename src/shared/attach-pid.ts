/** `attach_pid` as every TypeScript surface calls it. */
import { holdsCaller } from "./identity.js";
import type { AttachPidResult, JobIdentity } from "./protocol.js";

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
): Promise<AttachPidResult & Record<string, unknown>> {
  const known = outliving.filter((pgid) => pgid !== undefined);
  const ignorePgids = known.length === outliving.length ? known : undefined;
  const res: AttachPidResult & Record<string, unknown> = await client.request("attach_pid", { permitToken, pid, ignorePgids, holdsCaller: holdsCaller(pid), job });
  if (res.tracks) return res;
  return { ...res, tracks: "pid", note: "The running daemon is an older version: it tracks this pid only, and the permit is released when it exits, even if its children still run." };
}
