/** The adapters' tools as a harness calls them: the MCP server over stdio, the OpenCode plugin through its API surface. */
import { type CleanupScope, type DaemonHandle, mcpMainPath, onCleanup, setEnv, tempDir } from "./testutil.js";
import { EventEmitter, on } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import plugin from "../adapters/opencode/plugin.js";

export async function connectMcp(t: CleanupScope, d: Pick<DaemonHandle, "env">, extraEnv: Record<string, string> = {}, args = [mcpMainPath]): Promise<Client> {
  const client = new Client({ name: "load-lock-test", version: "0.1.0" }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: { ...d.env, ...extraEnv },
  });
  onCleanup(t, () => client.close());
  await client.connect(transport);
  return client;
}

type Execute = (input: unknown, context: unknown) => Promise<{ content: { text: string }[] }>;

/** Calls a tool of the OpenCode plugin and parses its answer. */
export type CallTool = (name: string, input?: unknown) => Promise<any>;

export async function openCodeTools(t: CleanupScope, d: DaemonHandle): Promise<CallTool & { names: string[]; wakeups: string[]; emit: (event: unknown) => void }> {
  setEnv({ LOAD_LOCK_STATE_DIR: d.dir, LOAD_LOCK_SOCKET: d.sock, LOAD_LOCK_NO_SPAWN: "1", TMPDIR: tempDir("ll-oc-", t) }, t);
  const tools = new Map<string, Execute>();
  const wakeups: string[] = [];
  const events = new EventEmitter();
  const ctx = {
    location: { directory: d.dir },
    tool: {
      transform: (edit: (editor: unknown) => void) =>
        edit({ namespace: () => {}, add: (tool: { name: string; execute: Execute }) => tools.set(tool.name, tool.execute) }),
    },
    session: { hook: async () => {}, synthetic: async ({ text }: { text: string }) => void wakeups.push(text) },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        for await (const [event] of on(events, "event", { signal })) yield event;
      },
    },
    skill: { transform: () => {} },
  };
  const dispose = await (plugin as any).setup(ctx);
  onCleanup(t, () => dispose());
  const call: CallTool = async (name, input = {}) => JSON.parse((await tools.get(name)!(input, { sessionID: "ses_1" })).content[0].text);
  return Object.assign(call, { names: [...tools.keys()], wakeups, emit: (event: unknown) => void events.emit("event", event) });
}
