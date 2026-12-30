/** What a tool of the table is, and what an adapter gives it. */
import type { LLClient } from "../shared/client.js";
import type { InputSchema } from "../shared/input-schema.js";
import type { EntrySnapshot } from "../shared/protocol.js";
import type { PermitJob } from "../shared/run-job.js";

/** The session a tool is called from, as its adapter knows it. */
export interface ToolHost {
  client: LLClient;
  agentId: string;
  /** Only when the harness process runs this one session. */
  harness?: string;
  agentLabel?: string;
  cwd: string;
  /** The jobs of `run_with_permit`, kept from one call to the next. */
  jobs: Map<string, PermitJob>;
  /** Given each start of a job by `run_with_permit`, which settles once the permit is associated or the start has failed. */
  onJobStart?: (start: Promise<PermitJob>) => void;
  /** The process groups that outlive a job, for `attach_pid`; undefined for one that could not be read. */
  outlivingGroups: () => (number | undefined)[];
  /** The agent ids the adapter sends heartbeats for beside `agentId`: the tools add those they took a permit as. */
  renewed: Set<string>;
  /** See startsInBash. */
  inBash?: boolean;
  /** See AcquireParams.session. */
  session?: string;
  /** Given each request the session asks for, joins, claims or starts; `counted` as in AcquireResult, when the answer says it. */
  onRequest?: (entry: EntrySnapshot, counted?: boolean) => void;
  /** Aborted when the harness cancels the call. */
  signal?: AbortSignal;
}

/** A text is given to the agent as it is, anything else as JSON. */
export type ToolResult = string | Record<string, unknown>;

/** The tool did not do what was asked; `result` says why, with the offers of the agent. */
export class ToolRefusedError extends Error {
  constructor(readonly result: { error: string } & Record<string, unknown>) {
    super(result.error);
  }
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  input: InputSchema & { type: "object"; properties: Readonly<Record<string, InputSchema>>; required: readonly string[] };
  /** `input` has been checked against the schema. */
  run(input: any, host: ToolHost): Promise<ToolResult>;
}

interface TypeOf {
  string: string;
  integer: number;
  boolean: boolean;
  object: Record<string, unknown>;
}

type InputOf<P extends Record<string, InputSchema>, R extends keyof P> = {
  [K in R]: TypeOf[P[K]["type"]];
} & {
  [K in Exclude<keyof P, R>]?: TypeOf[P[K]["type"]];
};

/** Types the input of `run` from the parameters declared. */
export function defineTool<const P extends Record<string, InputSchema>, const R extends keyof P & string = never>(tool: {
  name: string;
  title: string;
  description: string;
  params: P;
  required?: readonly R[];
  run(input: InputOf<P, R>, host: ToolHost): Promise<ToolResult>;
}): Tool {
  const { params, required = [], ...rest } = tool;
  return { ...rest, input: { type: "object", properties: params, required } };
}
