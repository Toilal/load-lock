/** The adapters' tools as a harness calls them: the MCP server over stdio, the OpenCode plugin through its API surface. */
import { type CleanupScope, type DaemonHandle, mcpMainPath, onCleanup, setEnv, tempDir } from "./testutil.js";
import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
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

/** A tool as the plugin registers it. */
export interface RegisteredTool {
  name: string;
  input: { properties: Record<string, any>; required?: string[] };
  execute: (input: unknown, context: unknown) => Promise<{ content: { text: string }[] }>;
}

export interface OpenCodePlugin {
  names: string[];
  registered: RegisteredTool[];
  /** The text a tool answers with. */
  text: (name: string, input?: unknown) => Promise<string>;
  wakeups: string[];
  /** The sessions woken, in the order of `wakeups`. */
  woken: string[];
  /** Calls a tool from a session of its own. */
  from: (sessionID: string, name: string, input: unknown) => Promise<any>;
  skills: { path: string; content: string }[];
  /** What the plugin adds to the system context of a model call. */
  context: () => Promise<string>;
  /** The shared temp dir, as the plugin sees it. */
  tmp: string;
  /** Sends an event of OpenCode to the plugin. */
  emit: (event: unknown) => void;
  /** Runs a command with the shell tool of OpenCode, as the session "ses_1" unless told: what the plugin says, and whether it let it start. */
  shell: (command: string, more?: { id?: string; workdir?: string; tool?: string; during?: () => Promise<unknown>; sessionID?: string }) => Promise<{ started: boolean; told: string }>;
  /** Sends the plugin's heartbeats, as its interval does. */
  beat: () => void;
}

/** Calls a tool of the OpenCode plugin and parses its answer. */
export type CallTool = (name: string, input?: unknown) => Promise<any>;

export async function openCodeTools(t: CleanupScope, d: Pick<DaemonHandle, "dir" | "sock">, noSpawn = "1", directory = d.dir): Promise<CallTool & OpenCodePlugin> {
  const home = tempDir("ll-oc-", t);
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  setEnv({ LOAD_LOCK_STATE_DIR: d.dir, LOAD_LOCK_SOCKET: d.sock, LOAD_LOCK_NO_SPAWN: noSpawn, TMPDIR: tmp }, t);
  const tools = new Map<string, RegisteredTool>();
  const skills: OpenCodePlugin["skills"] = [];
  let onContext: (event: { system: { text: string }[] }) => Promise<void>;
  const wakeups: string[] = [];
  const woken: string[] = [];
  const events = new EventEmitter();
  const toolHooks = new Map<string, (event: any) => unknown>();
  const ctx = {
    location: { directory },
    tool: {
      transform: (edit: (editor: unknown) => void) =>
        edit({ namespace: () => {}, add: (tool: RegisteredTool) => tools.set(tool.name, tool) }),
      hook: async (name: string, hook: (event: any) => unknown) => void toolHooks.set(name, hook),
    },
    session: { hook: async (_name: string, hook: typeof onContext) => void (onContext = hook), synthetic: async ({ sessionID, text }: { sessionID: string; text: string }) => void (wakeups.push(text), woken.push(sessionID)) },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        for await (const [event] of on(events, "event", { signal })) yield event;
      },
    },
    skill: { transform: (edit: (editor: unknown) => void) => edit({ add: (skill: OpenCodePlugin["skills"][number]) => skills.push(skill) }) },
  };
  const { setInterval } = globalThis;
  let beat = () => {};
  globalThis.setInterval = ((fn: () => void, ms: number) => setInterval((beat = fn), ms)) as typeof setInterval;
  let dispose: () => void;
  try {
    dispose = (plugin as any).setup(ctx);
  } finally {
    globalThis.setInterval = setInterval;
  }
  onCleanup(t, () => dispose());
  const textFor = async (sessionID: string, name: string, input: unknown) => (await tools.get(name)!.execute(input, { sessionID })).content[0].text;
  const text: OpenCodePlugin["text"] = (name, input = {}) => textFor("ses_1", name, input);
  const from: OpenCodePlugin["from"] = async (sessionID, name, input) => JSON.parse(await textFor(sessionID, name, input));
  const call: CallTool = async (name, input) => JSON.parse(await text(name, input));
  const context = async () => {
    const system: { text: string }[] = [];
    await onContext({ system });
    return system.map((part) => part.text).join("\n");
  };
  const shell: OpenCodePlugin["shell"] = async (command, { id = "call_1", workdir, tool = "shell", during, sessionID = "ses_1" } = {}) => {
    const event = { tool, sessionID, id, input: { command, ...(workdir !== undefined && { workdir }) } };
    try {
      await toolHooks.get("execute.before")!(event);
    } catch (err) {
      return { started: false, told: (err as Error).message };
    }
    await during?.();
    const after = { ...event, status: "completed", result: { content: [{ type: "text", text: "the output" }] } };
    await toolHooks.get("execute.after")!(after);
    const [output, ...added] = after.result.content;
    assert.equal(output.text, "the output");
    return { started: true, told: added.map(({ text }) => text).join("\n") };
  };
  const emit = (event: unknown) => void events.emit("event", event);
  return Object.assign(call, { names: [...tools.keys()], registered: [...tools.values()], text, from, wakeups, woken, skills, context, tmp, emit, shell, beat });
}
