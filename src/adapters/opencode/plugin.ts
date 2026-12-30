/**
 * load-lock native plugin for OpenCode V2.
 *
 * Registered in the `plugins` array of opencode.json (see cli/harnesses/opencode.ts).
 * Provides:
 *  - the tools of src/tools/table.ts in the `load_lock` namespace
 *  - automatic policy injection on every model call via the session
 *    "context" hook (compaction-proof by construction)
 *  - idle wakeup: daemon watch -> ctx.session.synthetic when an offer
 *    targets an OpenCode session
 *  - a check of each shell command: a heavy one without a permit does not start
 *  - automatic per-session heartbeats (untracked leases never lapse until the
 *    session is deleted or OpenCode exits; the model never has to remember)
 *  - a registered skill with the detailed agent guide
 */
import type { Plugin } from "@opencode/plugin";
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { LLClient, unreachableBrief } from "../../shared/client.js";
import { checkCommand, heldBy } from "../../shared/command-check.js";
import { standingOffer } from "../../shared/offers.js";
import type { EntrySnapshot, MachineEvent } from "../../shared/protocol.js";
import { POLICY_BRIEF, SETUP_HINT } from "../../policy/text.js";
import type { PermitJob } from "../../shared/run-job.js";
import { cancelWaiting, type RequestAs } from "../../shared/cancel-waiting.js";
import { heavyCommandsBrief } from "../../shared/heavy-commands.js";
import { processGroup } from "../../shared/identity.js";
import { checkInput } from "../../shared/input-schema.js";
import { agentGuidePath } from "../../shared/agent-guide.js";
import { poolsBrief } from "../../shared/pool-names.js";
import { detectCliDrift } from "../../shared/drift.js";
import { packageVersion } from "../../shared/version.js";
import { guideOrBrief, TOOLS } from "../../tools/table.js";
import { type Tool, ToolRefusedError, type ToolResult } from "../../tools/tool.js";

const client = new LLClient();
/** By session that called a tool, the agents whose untracked permits it keeps alive: itself, and those it acts as. */
const renewedBy = new Map<string, Set<string>>();
/** By request id, the requests that sessions acquired or rejoined under another agent id. */
const requestsAs = new Map<string, SharedRequest>();
const jobs = new Map<string, PermitJob>();

interface SharedRequest {
  agentId: string;
  /** The last one gets the wakeup. */
  sessions: Set<string>;
  /** Whether the daemon knows which sessions rely on it. */
  counted: boolean;
}

const ENDED = new Set<MachineEvent["type"]>(["released", "auto_released", "reclaimed", "cancelled"]);

function noteRequest(sessionID: string, { requestId, agentId }: EntrySnapshot, counted?: boolean): void {
  if (agentId === sessionID) return;
  const request = requestsAs.get(requestId) ?? { agentId, sessions: new Set(), counted: false };
  requestsAs.set(requestId, request);
  request.sessions.delete(sessionID);
  request.sessions.add(sessionID);
  request.counted = counted ?? request.counted;
}

/** Forgets that a session made its requests, and returns them. */
function forgetRequests(sessionID: string): RequestAs[] {
  const made: RequestAs[] = [];
  for (const [requestId, { agentId, sessions, counted }] of requestsAs) {
    if (!sessions.delete(sessionID)) continue;
    if (!sessions.size) requestsAs.delete(requestId);
    if (counted) made.push({ requestId, agentId });
  }
  return made;
}

async function statusBrief(): Promise<string> {
  try {
    return poolsBrief((await client.request("status", {}, { spawnDaemon: false })).pools);
  } catch (err) {
    return unreachableBrief(err);
  }
}

const toolContent = (result: ToolResult) => ({
  content: [{ type: "text" as const, text: typeof result === "string" ? result : JSON.stringify(result, null, 2) }],
});

/** By session and call of the shell tool, what to add to its result. */
const reminders = new Map<string, string>();
const MAX_REMINDERS = 100;
/** The providers that number their calls give two sessions the same id. */
const callKey = ({ sessionID, id }: { sessionID: string; id: string }) => `${sessionID} ${id}`;

type Part = { type: "text"; text: string };
const contentParts = <P>(content: string | P | readonly P[] | undefined): (Exclude<P, string> | Part)[] =>
  (content === undefined ? [] : Array.isArray(content) ? content : [content]).map((part) => (typeof part === "string" ? { type: "text", text: part } : part));

/** The permits of a session, those it took as another agent included, but not the others of that agent. */
async function heldIn(c: LLClient, sessionID: string): Promise<EntrySnapshot[]> {
  const agents = new Set([sessionID, ...[...requestsAs.values()].filter(({ sessions }) => sessions.has(sessionID)).map(({ agentId }) => agentId)]);
  return (await heldBy(c, agents)).filter((e) => e.agentId === sessionID || requestsAs.get(e.requestId)?.sessions.has(sessionID));
}

/** Throws, which keeps the command from starting and gives the model the message, when it is heavy and the session has no permit. */
async function checkBeforeStart({ id, sessionID, input }: { id: string; sessionID: string; input: unknown }, directory: string): Promise<void> {
  const { command, workdir } = (input ?? {}) as { command?: unknown; workdir?: unknown };
  if (typeof command !== "string") return;
  const cwd = typeof workdir === "string" ? resolve(directory, workdir) : directory;
  const verdict = await checkCommand(command, cwd, (c) => heldIn(c, sessionID));
  if (verdict?.setting === "refuse") throw new Error(verdict.text);
  if (!verdict) return;
  reminders.set(callKey({ sessionID, id }), verdict.text);
  if (reminders.size > MAX_REMINDERS) reminders.delete(reminders.keys().next().value!);
}

/** The agent is its id, or in other versions of OpenCode an object that names it. */
function agentLabel(agent: string | { name?: string; id?: string } | undefined): string {
  return `opencode:${(typeof agent === "string" ? agent : (agent?.name ?? agent?.id)) || "agent"}`;
}

async function runTool(tool: Tool, input: any, context: any, cwd: string): Promise<ToolResult> {
  const sessionID: string = context.sessionID;
  const renewed = renewedBy.get(sessionID) ?? new Set([sessionID]);
  renewedBy.set(sessionID, renewed);
  checkInput(tool.input, input, tool.name);
  try {
    return await tool.run(input, {
      client,
      agentId: sessionID,
      agentLabel: agentLabel(context.agent),
      cwd,
      jobs,
      renewed,
      outlivingGroups: () => [processGroup(process.pid)],
      session: sessionID,
      onRequest: (entry, counted) => noteRequest(sessionID, entry, counted),
      signal: context.signal,
    });
  } catch (err) {
    if (err instanceof ToolRefusedError) return err.result;
    throw err;
  }
}

const plugin: Plugin.Plugin = {
  id: "load-lock",
  setup(ctx) {
    // Drift notice (issue #38): when this adapter copy is NEWER than the
    // `load-lock` CLI that PATH resolves to (opencode refreshed its cache
    // copy but the global install was never updated), surface one clear
    // notice naming the exact command — on stderr at init, and once in the
    // injected context. Notify only: nothing is ever auto-installed. Note
    // the honest limitation (docs/OPERATIONS.md): a harness session that
    // was already running keeps the OLD adapter code in memory until the
    // harness itself restarts — this fires from the NEW copy at its init.
    const cliDrift = detectCliDrift(packageVersion());
    if (cliDrift) process.stderr.write(cliDrift.message + "\n");
    const DRIFT_NOTE = cliDrift ? "\n\n" + cliDrift.message : "";

    // ------------------------------------------------------------- tools
    ctx.tool.transform((editor) => {
      editor.namespace({
        name: "load_lock",
        description:
          "Machine-wide heavy-work budget shared by all agents on this machine. Acquire before heavy work; claim offers promptly; release when done.",
      });

      for (const tool of TOOLS) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: { ...tool.input },
          options: { namespace: "load_lock" },
          execute: async (input: any, context: any) => toolContent(await runTool(tool, input, context, ctx.location.directory)),
        });
      }
    });

    // ------------------------------------------- policy on every model call
    void ctx.session.hook("context", async (event) => {
      const parts = [POLICY_BRIEF, SETUP_HINT, heavyCommandsBrief(ctx.location.directory), await statusBrief()];
      event.system.push({ type: "text", text: parts.filter(Boolean).join("\n\n") + DRIFT_NOTE });
    });

    // ------------------------------------------- heavy commands without a permit
    void ctx.tool.hook?.("execute.before", (event) => (event.tool === "shell" ? checkBeforeStart(event, ctx.location.directory) : undefined));
    void ctx.tool.hook?.("execute.after", (event) => {
      const text = reminders.get(callKey(event));
      if (text === undefined) return;
      reminders.delete(callKey(event));
      if (event.status === "completed") event.result = { ...event.result, content: [...contentParts(event.result.content), { type: "text", text }] };
    });

    // -------------------------------------------------- idle wakeup via watch
    void client
      .watch("*", async (raw) => {
        const ev = raw as unknown as MachineEvent;
        if (ENDED.has(ev.type)) requestsAs.delete(ev.entry?.requestId ?? "");
        if (ev.type !== "offered" || !ev.targetAgent) return;
        try {
          const own = renewedBy.has(ev.targetAgent);
          // The event of an offer made by a rejoin precedes the answer to it: once the
          // daemon has answered a later call, requestsAs knows who rejoined.
          const offer = await standingOffer(client, own ? ev : { ...ev, offerToken: undefined });
          if (!own) await setImmediate();
          const sessionID = own ? ev.targetAgent : [...(requestsAs.get(ev.entry?.requestId ?? "")?.sessions ?? [])].at(-1);
          if (!offer || !sessionID) return;
          const seconds = Math.max(0, Math.round(((offer.offerExpiresAt ?? Date.now()) - Date.now()) / 1000));
          await ctx.session.synthetic({
            sessionID: sessionID as any,
            text:
              `load-lock: capacity was reserved for your request (${ev.entry?.requestId}). ` +
              `It expires in ~${seconds}s. Call load_lock_claim with offer_token "${offer.offerToken}"${own ? "" : " and the agent_id you gave to acquire"} now, then start your heavy work.`,
            description: "load-lock permit offer",
          });
        } catch {
          /* the session or the daemon may be gone */
        }
      }, { spawnDaemon: false })
      .catch(() => {});

    // ---------------------------------------------------- deleted sessions
    const unloaded = new AbortController();
    void (async () => {
      for await (const ev of ctx.event.subscribe({ signal: unloaded.signal })) {
        if (ev.type !== "session.deleted") continue;
        renewedBy.delete(ev.data.sessionID);
        void cancelWaiting(client, { agentId: ev.data.sessionID }, forgetRequests(ev.data.sessionID)).catch(() => {});
      }
    })().catch(() => {});

    // -------------------------------------------- automatic heartbeats
    const hb = setInterval(() => {
      for (const agentId of new Set([...renewedBy.values()].flatMap((agents) => [...agents]))) {
        void client.request("heartbeat", { agentId }, { spawnDaemon: false }).catch(() => {});
      }
    }, 30_000);
    hb.unref?.();

    // ------------------------------------------------------------ skill
    try {
      ctx.skill.transform((editor) => {
        editor.add({
          id: "load-lock" as any,
          name: "load-lock coordination" as any,
          description:
            "Detailed guide for the machine-wide heavy-work semaphore: heavy-vs-light heuristics, offer claiming, background jobs, configuration and recovery.",
          path: agentGuidePath() as any,
          content: guideOrBrief(),
        });
      });
    } catch {
      /* skill API optional */
    }

    return () => {
      clearInterval(hb);
      unloaded.abort();
      client.close();
    };
  },
};

export default plugin;
