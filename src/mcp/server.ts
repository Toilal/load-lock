/**
 * load-lock MCP server (stdio) — the universal adapter for harnesses that
 * speak MCP (Claude Code, Codex CLI, Gemini CLI, Copilot CLI, Cline, Roo,
 * Goose, ...). Each harness session spawns one MCP server process per
 * registration; the session-derived agent identity (issue #50, see
 * shared/identity.ts) routes offers back through tool results and watch
 * pushes, and is shared by every registration in the same session.
 *
 * Notification honesty (see docs/COMPATIBILITY.md): MCP transports can
 * surface server-initiated *messages*, but most harnesses do not inject them
 * into the model's context. load-lock therefore relies on:
 *   (a) tool-boundary delivery — every tool result carries the agent's
 *       outstanding offers (`offers`), except errors and agent_guide's text;
 *   (b) bounded blocking wait in acquire (waitMs) and wait_for_turn
 *       (the "sleep until it is my turn" tool);
 *   (c) harness-specific idle wakeup (hooks/plugins) where verified.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";

import { LLClient } from "../shared/client.js";
import { BASH_POLICY_BRIEF, POLICY_BRIEF, SETUP_HINT } from "../policy/text.js";
import { startsInBash } from "../shared/bash-start.js";
import { detectCliDrift, type CliDrift } from "../shared/drift.js";
import { packageVersion } from "../shared/version.js";
import { harnessGroup, processGroup, sessionIdentity } from "../shared/identity.js";
import type { InputSchema } from "../shared/input-schema.js";
import { jobSettled, type PermitJob } from "../shared/run-job.js";
import { descriptionOf, TOOLS } from "../tools/table.js";
import { type ToolHost, ToolRefusedError, type ToolResult } from "../tools/tool.js";

export interface McpServerOptions {
  client: LLClient;
  serverName?: string;
  /** Overridden by OpenCode's per-request session metadata when present. */
  agentId?: string;
  /**
   * CLI-drift notice to surface (issue #38). Defaults to auto-detection at
   * build time (this adapter copy vs. the PATH-resolved CLI copy);
   * pass null to suppress / a value to inject in tests.
   */
  drift?: CliDrift | null;
  /** Interval of the heartbeats that keep untracked permits (default 30 s). */
  heartbeatMs?: number;
  /** Aborted once the harness is gone: its untracked permits are renewed no more. */
  harnessGone?: AbortSignal;
  onJobStart?: ToolHost["onJobStart"];
  /** Given each call of a tool, which settles with its answer. */
  onCall?: (call: Promise<ToolResult>) => void;
}

export function buildServer(opts: McpServerOptions): McpServer {
  const client = opts.client;
  // Session-derived (issue #50): two registrations in one harness session
  // (plugin-bundled + standalone) resolve to the same id; the per-process
  // random id remains the fallback when no session can be found.
  const session = sessionIdentity({
    override: opts.agentId,
    fallback: "agt_" + process.pid.toString(36) + Math.random().toString(36).slice(2, 8),
  });
  // Drift notice (issue #38): one clear notice naming the exact command when
  // this adapter copy is newer than the PATH-installed CLI. Notify only —
  // never auto-install. Printed to stderr at init and embedded in the
  // initialize instructions so any MCP client sees it exactly once.
  const drift = opts.drift !== undefined ? opts.drift : detectCliDrift(packageVersion());
  if (drift) process.stderr.write(drift.message + "\n");
  const inBash = startsInBash();
  const server = new McpServer(
    { name: opts.serverName ?? "load-lock", version: packageVersion() },
    { instructions: (inBash ? BASH_POLICY_BRIEF : POLICY_BRIEF) + "\n\n" + SETUP_HINT + (drift ? "\n\n" + drift.message : "") },
  );

  const host: ToolHost = {
    client,
    agentId: session.id,
    harness: session.harness,
    cwd: process.cwd(),
    inBash,
    jobs: new Map(),
    onJobStart: opts.onJobStart,
    renewed: new Set(),
    outlivingGroups: () => [processGroup(process.pid), harnessGroup()],
  };
  const content = (result: ToolResult) => [{ type: "text" as const, text: typeof result === "string" ? result : JSON.stringify(result, null, 2) }];

  for (const tool of TOOLS) {
    const inputSchema = z.object(zodShape(tool.input)).meta({ additionalProperties: false });
    server.registerTool(tool.name, { title: tool.title, description: descriptionOf(tool, inBash), inputSchema }, async (input, extra) => {
      try {
        const call = tool.run(input, { ...host, signal: extra?.signal });
        opts.onCall?.(call);
        return { content: content(await call) };
      } catch (err) {
        if (err instanceof ToolRefusedError) return { content: content(err.result), isError: true };
        throw err;
      }
    });
  }

  // Automatic adapter heartbeat: while this server process lives, the untracked
  // permits of this session, and those it took as another agent, keep their
  // lease; if the harness session dies, the lease lapses and the daemon
  // reclaims. The model never has to remember. Servers sharing a session
  // identity each renew the same lease; heartbeats are idempotent, so that is
  // harmless.
  const heartbeat = setInterval(() => {
    if (opts.harnessGone?.aborted) return clearInterval(heartbeat);
    const others = [...host.renewed].filter((id) => id !== host.agentId);
    for (const caller of [{ agentId: host.agentId, harness: host.harness }, ...others.map((agentId) => ({ agentId }))]) {
      void client.request("heartbeat", caller, { spawnDaemon: false }).catch(() => {
        /* no daemon: the next tool call starts one, which gives the leases afresh */
      });
    }
  }, opts.heartbeatMs ?? 30_000);
  heartbeat.unref?.();

  return server;
}

function zodShape({ properties = {}, required = [] }: InputSchema): Record<string, z.ZodTypeAny> {
  return Object.fromEntries(
    Object.entries(properties).map(([name, schema]) => [name, required.includes(name) ? toZod(schema) : toZod(schema).optional()]),
  );
}

function toZod(schema: InputSchema): z.ZodTypeAny {
  const type = zodType(schema);
  return schema.description ? type.describe(schema.description) : type;
}

function zodType(schema: InputSchema): z.ZodTypeAny {
  switch (schema.type) {
    case "string":
      return schema.minLength === undefined ? z.string() : z.string().min(schema.minLength);
    case "integer": {
      // Not int(): it refuses what lies beyond the safe integers, and advertises these bounds.
      const integer = z.number().refine(Number.isInteger, "expected an integer").meta({ type: "integer" });
      return schema.minimum === undefined ? integer : integer.min(schema.minimum);
    }
    case "boolean":
      return z.boolean();
    case "object":
      // catchall: z.record advertises `propertyNames`, which some model APIs refuse.
      if (schema.additionalProperties && !schema.properties) return z.object({}).catchall(toZod(schema.additionalProperties));
      // passthrough: the daemon refuses unknown keys, which zod would drop in silence.
      return z.object(zodShape(schema)).passthrough();
  }
}

/** How long a server that exits waits for the daemon to answer the calls given up. */
const GIVE_BACK_MS = 1_000;

/**
 * Serves the harness on stdio, and exits once it is gone: when stdin ends, or
 * after the jobs of `run_with_permit` that still run: it releases their permits
 * and removes their output. The leases then end by themselves, and the queued requests keep their
 * place until the daemon expires them.
 */
export async function runStdioMcp(opts: Pick<McpServerOptions, "agentId" | "heartbeatMs"> = {}): Promise<never> {
  const client = new LLClient();
  const harnessGone = new AbortController();
  const gone = new Promise((resolve) => harnessGone.signal.addEventListener("abort", resolve, { once: true }));
  for (const event of ["end", "close"]) process.stdin.once(event, () => harnessGone.abort());
  process.stdout.on("error", () => harnessGone.abort());
  const starts: Promise<PermitJob>[] = [];
  const calls = new Set<Promise<ToolResult>>();
  const onCall = (call: Promise<ToolResult>): void => {
    calls.add(call);
    const settled = () => calls.delete(call);
    call.then(settled, settled);
  };
  const server = buildServer({ ...opts, client, harnessGone: harnessGone.signal, onJobStart: (start) => starts.push(start), onCall });
  // The transport also closes by itself, on a message that is too long.
  server.server.onclose = () => harnessGone.abort();
  await server.connect(new StdioServerTransport());

  await gone;
  client.retire();
  // Aborts the calls: they give back the permits that nobody would read of.
  await server.close();
  // A job whose permit is not associated yet would be killed with the connection.
  const started = await Promise.allSettled(starts);
  await Promise.race([Promise.allSettled(calls).then(() => client.givenBack()), delay(GIVE_BACK_MS)]);
  client.close();
  await Promise.allSettled(calls);
  await Promise.all(started.map((start) => start.status === "fulfilled" && jobSettled(start.value)));
  process.exit(0);
}
