/** The mark that the processes of a job carry in their environment, by which the daemon finds the detached ones. */
import { createHash } from "node:crypto";

export const JOB_MARK_ENV = "LOAD_LOCK_JOB";

/** A digest, since any process of the user can read an environment, and the token is its owner's alone. */
export const jobMark = (permitToken: string): string => createHash("sha256").update(`job:${permitToken}`).digest("hex").slice(0, 32);
