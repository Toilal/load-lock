/**
 * load-lock harness hook handlers (Claude Code, Codex CLI, Cursor).
 *
 * These are invoked by the harness's hook system with the harness's hook
 * JSON on stdin. They are intentionally fast (one daemon RPC or none) and
 * never fail the harness on daemon unavailability.
 *
 * Verified semantics (docs/COMPATIBILITY.md):
 *  - Claude Code SessionStart: plain-text stdout becomes context; installed
 *    without a matcher, it fires after compaction too.
 *  - Claude Code Stop: {"decision":"block","reason":...} continues Claude
 *    with the reason as a new user prompt (idle wakeup); stop_hook_active
 *    guards against loops.
 *  - Claude Code SessionEnd: runs on exit, /clear and interactive /resume; all
 *    the hooks of the event share 1.5 s by default, and their output is ignored.
 *  - Claude Code async hooks (async + asyncRewake): exit code 2 + stderr
 *    wakes Claude with a system reminder — used by await-offer.
 *  - Codex SessionStart/SubagentStart: plain stdout = additionalContext.
 *  - Codex Stop: {"decision":"block","reason":...} continues; async hooks
 *    cannot wake an idle Codex session (documented limitation).
 *  - Cursor Stop (hooks v1, https://cursor.com/docs/hooks): stdin carries
 *    workspace_roots (no cwd) and loop_count; stdout JSON
 *    {"followup_message":...} is auto-submitted as the next user message
 *    (idle wakeup). loop_count > 0 guards against followup loops. Verified
 *    against the official docs only (contract-tested, not live-verified).
 */
import { isAbsolute, relative, sep } from "node:path";
import { cancelWaiting } from "../shared/cancel-waiting.js";
import { LLClient } from "../shared/client.js";
import { HARNESS_SESSION_ENV, harnessProcess, sessionIdentity } from "../shared/identity.js";
import type { OwnerEntrySnapshot, PendingResult } from "../shared/protocol.js";
import { MAX_CWD, boundedText } from "../shared/text.js";
import { POLICY_BRIEF, SETUP_HINT } from "../policy/text.js";

interface HookInput {
  session_id?: string;
  cwd?: string;
  source?: string;
  agent_id?: string;
  agent_type?: string;
  stop_hook_active?: boolean;
  hook_event_name?: string;
  // Cursor stop-hook fields (hooks v1)
  conversation_id?: string;
  workspace_roots?: string[];
  loop_count?: number;
}

async function readStdin(): Promise<HookInput> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function machineBrief(): Promise<string> {
  try {
    const c = new LLClient();
    await c.connect();
    try {
      const st = (await c.request("status", {})) as any;
      const parts: string[] = [];
      for (const p of st.pools) {
        parts.push(
          `pool "${p.pool}": ${p.used}/${p.capacity} in use` +
            (p.queue.length ? `, ${p.queue.length} queued` : ""),
        );
      }
      const insp = (await c.request("inspect", {})) as any;
      return `Current machine: ~${insp.cpu.effectiveCores} effective core(s), ${(
        insp.memory.effectiveLimitBytes / 1024 ** 3
      ).toFixed(1)} GiB effective memory; ${insp.pressure.note}\nload-lock now: ${parts.join("; ")}.`;
    } finally {
      c.close();
    }
  } catch {
    return "load-lock daemon is not reachable right now; it will auto-start on your first load-lock tool call. Use the tools per the policy above when doing heavy work.";
  }
}

/**
 * Daemon-side dedupe (issue #54): duplicate hook wiring (loose hooks +
 * plugin, two plugins, ...) fires each hook several times. Only the first
 * caller per (harness, session, event, occurrence) acts. Fails open: no
 * session id, an old daemon without hook_once, or any error => act as before.
 */
async function firstHook(
  c: LLClient,
  harness: string,
  event: string,
  sessionId: string | undefined,
  opts: { occurrence?: string; hold?: boolean } = {},
): Promise<boolean> {
  if (!sessionId) return true;
  try {
    const r = (await c.request("hook_once", { harness, sessionId, event, ...opts })) as { first?: unknown };
    return r.first !== false;
  } catch {
    return true;
  }
}

/** Read by the model as a prompt: only fixed words and what the daemon generated, never the text of a request. */
function claimInstruction(offer: OwnerEntrySnapshot, seconds: number, matchedByCwd: boolean): string {
  return (
    `load-lock: capacity is now reserved for ${matchedByCwd ? "a request from this directory" : "you"} ` +
    `(request ${offer.requestId}; the load-lock pending tool shows its op_key and reason` +
    `${matchedByCwd ? ", unless it is another agent's: leave it then" : ""}). Claim it NOW with the load-lock claim tool ` +
    `passing offer_token "${offer.offerToken}" — the reservation expires in ~${seconds}s and passes to the next ` +
    `agent if unused. After claiming, start your heavy work immediately (run_with_permit / attach_pid / mark_started).`
  );
}

/**
 * The offers of the session. Its requests carry the agent id its CLI or MCP
 * server derived, which may not be the one a hook derives: an MCP server keeps
 * the session id it was started with, and may be given fewer environment
 * variables. They also carry the harness process, an ancestor of the hook too.
 * That process may serve conversations in several projects, but for Claude
 * Code: only the offers of the workspace of the hook are kept then. Without a
 * session id, or anything to go by, offers are matched by cwd.
 */
async function sessionOffers(c: LLClient, harness: string, sessionId: string | undefined, cwd: string): Promise<OwnerEntrySnapshot[]> {
  const exported = HARNESS_SESSION_ENV.find((h) => h.harness === harness);
  const env = exported && sessionId ? { ...process.env, [exported.env]: sessionId } : process.env;
  const agentId = sessionId && sessionIdentity({ env, fallback: "" }).id;
  const { offers } = (await (agentId
    ? c.request("pending", { agentId, harness: harnessProcess()?.id })
    : c.request("offers_for_cwd", { cwd }))) as Pick<PendingResult, "offers">;
  return !agentId || exported?.oneSessionPerProcess ? offers : offers.filter((o) => !o.cwd || sameWorkspace(o.cwd, cwd));
}

/** Longest a session end takes, once Node is started: it has 1.5 s in all. */
const SESSION_END_MS = 1_000;

/**
 * Cancels what a Claude Code session still waits for. LOAD_LOCK_AGENT is left
 * out: other sessions may run under the same one.
 */
async function endSession(sessionId: string): Promise<void> {
  const { id } = HARNESS_SESSION_ENV.find((h) => h.harness === "claude-code")!;
  const c = new LLClient({ spawnDaemon: false });
  const late = setTimeout(() => c.close(), SESSION_END_MS);
  try {
    await cancelWaiting(c, { agentId: id(sessionId), harness: harnessProcess()?.id });
  } catch {
    /* daemon down or slow: what stays is paused once offered, then expires */
  } finally {
    clearTimeout(late);
    c.close();
  }
}

/** One is the other, or a folder of it. */
function sameWorkspace(a: string, b: string): boolean {
  [a, b] = [a, b].map((path) => boundedText(path, MAX_CWD));
  const inside = (path: string) => path.split(sep)[0] !== ".." && !isAbsolute(path);
  return inside(relative(a, b)) || inside(relative(b, a));
}

/** Continues a stopping session with its oldest offer it was not told of, if any. */
async function deliverOffer(
  harness: string,
  event: string,
  sessionId: string | undefined,
  cwd: string,
  answer: (instruction: string) => object,
): Promise<void> {
  const c = new LLClient({ spawnDaemon: false });
  try {
    await c.connect();
    for (const o of await sessionOffers(c, harness, sessionId, cwd)) {
      // Occurrence = the offer: each offer is delivered once per session.
      if (!(await firstHook(c, harness, event, sessionId, { occurrence: o.offerToken }))) continue;
      const seconds = Math.max(0, Math.round(((o.offerExpiresAt ?? Date.now()) - Date.now()) / 1000));
      process.stdout.write(JSON.stringify(answer(claimInstruction(o, seconds, !sessionId))) + "\n");
      return;
    }
  } catch {
    /* daemon down: nothing to deliver */
  } finally {
    c.close();
  }
}

export async function hookCommand(rest: string[]): Promise<void> {
  const harness = rest[0];
  const event = rest[1];
  if (!harness || !event) {
    process.exit(0); // never break the harness on invocation mistakes
  }
  const input = await readStdin();
  const cwd = input.cwd || process.cwd();

  switch (`${harness}/${event}`) {
    // ------------------------------------------------------- session starts
    case "claude-code/session-start":
    case "codex/session-start":
    case "codex/subagent-start": {
      // Occurrence = SessionStart source (startup/resume/compact/...): a
      // later compaction must re-inject; duplicates of one firing must not.
      const c = new LLClient();
      let first = true;
      try {
        await c.connect();
        first = await firstHook(c, harness, event, input.session_id, { occurrence: input.source ?? input.agent_id });
      } catch {
        /* daemon down: no dedupe possible; machineBrief explains */
      } finally {
        c.close();
      }
      if (!first) return;
      process.stdout.write(POLICY_BRIEF + "\n\n" + SETUP_HINT + "\n\n" + (await machineBrief()) + "\n");
      return;
    }

    // ------------------------------------------------------------- wakeups
    case "claude-code/stop":
    case "codex/stop":
      if (input.stop_hook_active) return; // we already woke once for this stop; do not loop
      return deliverOffer(harness, event, input.session_id, cwd, (reason) => ({ decision: "block", reason }));

    // Cursor Stop (hooks v1): {"followup_message":...} is auto-submitted by
    // Cursor as the next user message — the documented loop-style idle
    // wakeup. loop_count counts prior stop-hook followups for this
    // conversation (starts at 0) — Cursor's stop_hook_active equivalent.
    case "cursor/stop":
      if ((input.loop_count ?? 0) > 0) return; // already woke once for this conversation; do not loop
      return deliverOffer(
        harness,
        event,
        input.conversation_id ?? input.session_id,
        input.workspace_roots?.[0] || process.cwd(),
        (followup_message) => ({ followup_message }),
      );

    case "claude-code/session-end":
      if (input.session_id) await endSession(input.session_id);
      return;

    // async + asyncRewake watcher (Claude Code only; Codex async hooks cannot
    // wake an idle session — documented).
    case "claude-code/await-offer": {
      const maxWaitMs = Number(process.env.LOAD_LOCK_AWAIT_MS ?? 10 * 60_000);
      const c = new LLClient({ spawnDaemon: false });
      try {
        await c.connect();
      } catch {
        process.exit(0); // daemon down; policy hooks will cover it
      }
      // One live watcher per session: the key is held on this connection
      // and released by the daemon when the watcher exits.
      let keyLost = false;
      c.onDisconnect(() => (keyLost = true));
      if (!(await firstHook(c, harness, event, input.session_id, { hold: true }))) {
        c.close();
        process.exit(0);
      }
      let woken = false;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(done);
          c.close();
          resolve();
        };
        const done = setTimeout(finish, maxWaitMs);
        const onEvent = async (ev: any) => {
          if (ev.type === "watch_started") {
            if (!keyLost) return;
            keyLost = false;
            if (!(await firstHook(c, harness, event, input.session_id, { hold: true }))) finish();
          } else if (ev.type === "offered") {
            const offers = await sessionOffers(c, harness, input.session_id, cwd);
            const offer = offers.find((o) => o.requestId === ev.entry?.requestId);
            if (!offer || woken) return;
            woken = true;
            const seconds = Math.max(0, Math.round(((offer.offerExpiresAt ?? Date.now()) - Date.now()) / 1000));
            process.stderr.write(
              `load-lock: capacity was just reserved for ${input.session_id ? "your request" : "a request from this directory"} ` +
                `(${offer.requestId}). It expires in ~${seconds}s. Call the load-lock pending tool now and ` +
                `claim the offer with the load-lock claim tool (offer_token), then start your heavy work immediately.`,
            );
            finish();
          }
        };
        c.watch("*", (ev) => void onEvent(ev).catch(() => {})).catch(finish);
      });
      process.exit(woken ? 2 : 0); // asyncRewake: exit 2 + stderr wakes Claude
    }

    default:
      process.exit(0);
  }
}
