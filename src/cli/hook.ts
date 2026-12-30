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
 *  - Claude Code PostToolUse: {"systemMessage":...} is shown to the user, not to
 *    the model — used by tell-queued.
 *  - Claude Code PreToolUse: hookSpecificOutput with permissionDecision "deny"
 *    keeps the command from starting, the model reading the reason instead of its
 *    output; with additionalContext alone, it starts and the model reads both —
 *    used by check-command. Codex PreToolUse: the same, `cwd` being that of the
 *    command.
 *  - Codex SessionStart/SubagentStart: plain stdout = additionalContext.
 *  - Codex Stop: {"decision":"block","reason":...} continues; async hooks
 *    cannot wake an idle Codex session (documented limitation).
 *  - Cursor Stop (hooks v1, https://cursor.com/docs/hooks): stdin carries
 *    workspace_roots (no cwd) and loop_count; stdout JSON
 *    {"followup_message":...} is auto-submitted as the next user message
 *    (idle wakeup). loop_count > 0 guards against followup loops. Verified
 *    against the official docs only (contract-tested, not live-verified).
 */
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BASH_START, bashFindsCli } from "../shared/bash-start.js";
import { cancelWaiting } from "../shared/cancel-waiting.js";
import { LLClient, unreachableBrief } from "../shared/client.js";
import { checkCommand, heldBy } from "../shared/command-check.js";
import { GIVE_BACK_POLL_MS, GiveBackWindow } from "../shared/give-back.js";
import { heavyCommandsBrief } from "../shared/heavy-commands.js";
import { HARNESS_SESSION_ENV, harnessArgv, harnessProcess, isDerivedId, sessionIdentity } from "../shared/identity.js";
import { realpathOr, within } from "../shared/paths.js";
import type { EntrySnapshot, OwnerEntrySnapshot, PendingResult, StatusResult } from "../shared/protocol.js";
import { startText } from "../shared/next-action.js";
import { MAX_CWD, boundedText } from "../shared/text.js";
import { BASH_POLICY_BRIEF, POLICY_BRIEF, SETUP_HINT } from "../policy/text.js";
import { poolsBrief } from "../shared/pool-names.js";
import { AWAIT_OFFER_MS } from "./claude-hooks.js";

interface HookInput {
  session_id?: string;
  cwd?: string;
  source?: string;
  agent_id?: string;
  agent_type?: string;
  stop_hook_active?: boolean;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: { command?: unknown };
  tool_use_id?: string;
  tool_response?: unknown;
  /** From the Hermes plugin: the agents that the session acts as. */
  agents?: string[];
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
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

async function machineBrief(c: LLClient): Promise<string> {
  const st = await c.request("status", {});
  const insp = (await c.request("inspect", {})) as any;
  return `Current machine: ~${insp.cpu.effectiveCores} effective core(s), ${(
    insp.memory.effectiveLimitBytes / 1024 ** 3
  ).toFixed(1)} GiB effective memory; ${insp.pressure.note}\n${poolsBrief(st.pools)}`;
}

/**
 * Daemon-side dedupe (issue #54): duplicate hook wiring (loose hooks +
 * plugin, two plugins, ...) fires each hook several times. Only the first
 * caller per (harness, session, event, occurrence) acts. No session id, an old
 * daemon without hook_once, or any error => `undecided`: by default, act.
 */
async function firstHook(
  c: LLClient,
  harness: string,
  event: string,
  sessionId: string | undefined,
  opts: { occurrence?: string; hold?: boolean; ttlMs?: number } = {},
  undecided = true,
): Promise<boolean> {
  if (!sessionId) return undecided;
  try {
    const r = (await c.request("hook_once", { harness, sessionId, event, ...opts })) as { first?: unknown };
    return r.first !== false;
  } catch {
    return undecided;
  }
}

const startsInBash = (harness: string) => harness === "claude-code" && bashFindsCli();

/** Read by the model as a prompt: only fixed words and what the daemon generated, never the text of a request. */
function claimInstruction(offer: OwnerEntrySnapshot, seconds: number, matchedByCwd: boolean, harness: string): string {
  return (
    `load-lock: capacity is now reserved for ${matchedByCwd ? "a request from this directory" : "you"} ` +
    `(request ${offer.requestId}; the load-lock pending tool shows its op_key and reason` +
    `${matchedByCwd ? ", unless it is another agent's: leave it then" : ""}). Claim it NOW with the load-lock claim tool ` +
    `passing offer_token "${offer.offerToken}" — the reservation expires in ~${seconds}s and passes to the next ` +
    `agent if unused. After claiming, start your heavy work immediately (${startsInBash(harness) ? `with the Bash tool: ${BASH_START}` : "run_with_permit / attach_pid / mark_started"}).`
  );
}

/**
 * What the session waits for. `waiting`: an offer may still come, or is there.
 * `claimed`: it has a permit no work started under, which a call given up may
 * give back.
 */
interface SessionWait {
  offers: OwnerEntrySnapshot[];
  waiting: boolean;
  claimed: boolean;
}

/** The agent id that the CLI and the MCP server of the session derive too, most of the time. */
function agentOf(harness: string, sessionId: string | undefined): string {
  const exported = HARNESS_SESSION_ENV.find((h) => h.harness === harness);
  const env = exported && sessionId ? { ...process.env, [exported.env]: sessionId } : process.env;
  return sessionId ? sessionIdentity({ env, fallback: "" }).id : "";
}

/**
 * The offers of the session. Its requests carry the agent id its CLI or MCP
 * server derived, which may not be the one a hook derives: an MCP server keeps
 * the session id it was started with, and may be given fewer environment
 * variables. They also carry the harness process, an ancestor of the hook too.
 * That process may serve conversations in several projects, but for Claude
 * Code: only the offers of the workspace of the hook are kept then. Without a
 * session id, or anything to go by, offers are matched by cwd, and what is
 * queued is not known.
 */
async function sessionWait(c: LLClient, harness: string, sessionId: string | undefined, cwd: string): Promise<SessionWait> {
  const exported = HARNESS_SESSION_ENV.find((h) => h.harness === harness);
  const agentId = agentOf(harness, sessionId);
  if (!agentId) {
    const found = await Promise.all(spellings(cwd).map((dir) => c.request("offers_for_cwd", { cwd: dir })));
    const offers = found.flatMap((r) => r.offers).sort((a, b) => (a.offerExpiresAt ?? 0) - (b.offerExpiresAt ?? 0));
    return { offers, waiting: cwd !== "", claimed: false };
  }
  const { offers, queue, held } = (await c.request("pending", { agentId, harness: harnessProcess()?.id })) as PendingResult;
  return {
    offers: exported?.oneSessionPerProcess ? offers : offers.filter((o) => !o.cwd || spellings(cwd).some((dir) => sameWorkspace(o.cwd!, dir))),
    waiting: offers.length + queue.length > 0,
    claimed: held.some((e) => e.phase === "claimed"),
  };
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

/**
 * The directory of a hook as its harness gives it, and with its links resolved
 * as most requests record theirs. The one of a request is never resolved: it
 * may be on a mount that no longer answers.
 */
function spellings(dir: string): string[] {
  return dir ? [...new Set([dir, realpathOr(dir)])] : [];
}

/** The current directory, "" once it was removed. */
function currentDir(): string {
  try {
    return process.cwd();
  } catch {
    return "";
  }
}

/** One is the other, or a folder of it. */
function sameWorkspace(a: string, b: string): boolean {
  [a, b] = [a, b].map((path) => boundedText(path, MAX_CWD));
  return within(a, b) || within(b, a);
}

/**
 * What tells of offers once: the session, or the process of a harness that
 * runs one at a time. Its session id changes on `/clear`, and is taken again
 * by the session that resumes a killed one.
 */
function offerKey(harness: string, sessionId: string | undefined): string | undefined {
  const oneSession = HARNESS_SESSION_ENV.find((h) => h.harness === harness)?.oneSessionPerProcess;
  return sessionId && ((oneSession && harnessProcess()?.id) || sessionId);
}

function secondsLeft(offer: OwnerEntrySnapshot): number {
  return Math.max(0, Math.round(((offer.offerExpiresAt ?? Date.now()) - Date.now()) / 1000));
}

/** The Stop hook and the watcher share the key: an offer is told by one of them, once as long as it stands. */
function firstToTell(c: LLClient, harness: string, key: string | undefined, offer: OwnerEntrySnapshot): Promise<boolean> {
  return firstHook(c, harness, "stop", key, { occurrence: offer.offerToken, ttlMs: (secondsLeft(offer) + 60) * 1000 });
}

/** Continues a stopping session with its oldest offer it was not told of, if any. */
async function deliverOffer(
  harness: string,
  sessionId: string | undefined,
  cwd: string,
  answer: (instruction: string) => object,
): Promise<void> {
  const c = new LLClient({ spawnDaemon: false });
  try {
    await c.connect();
    for (const o of (await sessionWait(c, harness, sessionId, cwd)).offers) {
      if (!(await firstToTell(c, harness, offerKey(harness, sessionId), o))) continue;
      process.stdout.write(JSON.stringify(answer(claimInstruction(o, secondsLeft(o), !sessionId, harness))) + "\n");
      return;
    }
  } catch {
    /* daemon down: nothing to deliver */
  } finally {
    c.close();
  }
}

/** After these, a request no longer waits for an offer. */
const WAIT_ENDED = ["claimed", "cancelled", "paused"];

/** Longer than a `load-lock wait` or a Stop hook running at the same time takes to deal with an offer. */
const SETTLE_MS = 1_000;

function awaitOfferMs(): number {
  const ms = Number(process.env.LOAD_LOCK_AWAIT_MS);
  return ms > 0 ? Math.min(ms, 2 ** 31 - 1) : AWAIT_OFFER_MS;
}

/**
 * `claude -p` with one prompt waits for its background hooks to end, but they
 * no longer wake it. Claude Code tells its hooks a terminal session ("cli") from
 * a headless run ("sdk-cli"), which its arguments do not always show: `-cp`, a
 * piped output, or on macOS, where they are split on spaces, a `-p` in a prompt.
 */
function runsOnePrompt(): boolean {
  const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT;
  if (entrypoint === "cli") return false;
  const argv = harnessArgv();
  const headless = entrypoint === "sdk-cli" || argv.includes("-p") || argv.includes("--print");
  const streamed = argv.includes("--input-format=stream-json") || argv[argv.indexOf("--input-format") + 1] === "stream-json";
  return headless && !streamed;
}

/**
 * Waits for an offer to the session: true once it is written on stderr, false
 * when the session waits for nothing, has another watcher, or time is up.
 * Exiting is the only way to wake the session, so its hooks start a watcher
 * again each time it may have begun to wait.
 */
async function awaitOffer(harness: string, event: string, input: HookInput, cwd: string): Promise<boolean> {
  if (runsOnePrompt()) return false;
  const sessionId = input.session_id;
  const key = offerKey(harness, sessionId);
  const c = new LLClient({ spawnDaemon: false });
  try {
    await c.connect();
  } catch {
    return false;
  }
  // The daemon frees the key with this connection.
  let keyLost = false;
  c.onDisconnect(() => (keyLost = true));
  // Undecided, the watchers started during a session would pile up.
  const atStart = (input.hook_event_name ?? "SessionStart") === "SessionStart";
  if (!(await firstHook(c, harness, event, key, { hold: true }, atStart))) {
    c.close();
    return false;
  }

  let woken = false;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(done);
      c.close();
      resolve();
    };
    const done = setTimeout(finish, awaitOfferMs());
    let latest = 0;
    const giveBack = new GiveBackWindow();
    /** Undefined once a later look has taken over. */
    const lookSettled = async (): Promise<SessionWait | undefined> => {
      const mine = ++latest;
      for (;;) {
        const seen = await sessionWait(c, harness, sessionId, cwd);
        if (!giveBack.lookAgain(!seen.waiting && seen.claimed)) return seen;
        await delay(GIVE_BACK_POLL_MS);
        if (mine !== latest) return undefined;
      }
    };
    const look = async () => {
      const seen = await lookSettled();
      if (!seen) return;
      if (!seen.waiting) return finish();
      if (!seen.offers.length) return;
      await delay(SETTLE_MS);
      const settled = await lookSettled();
      if (!settled) return;
      if (!settled.waiting) return finish();
      for (const offer of settled.offers) {
        if (woken || !(await firstToTell(c, harness, key, offer))) continue;
        woken = true;
        process.stderr.write(
          `load-lock: capacity was just reserved for ${sessionId ? "your request" : "a request from this directory"} ` +
            `(${offer.requestId}). It expires in ~${secondsLeft(offer)}s. Call the load-lock pending tool now and ` +
            `claim the offer with the load-lock claim tool (offer_token), then start your heavy work immediately.`,
        );
        return finish();
      }
    };
    const onEvent = async (ev: any) => {
      if (ev.type === "watch_started" && keyLost) {
        keyLost = false;
        if (!(await firstHook(c, harness, event, key, { hold: true }))) return finish();
      }
      if (["watch_started", "offered", ...WAIT_ENDED].includes(ev.type)) await look();
    };
    c.watch("*", (ev) => void onEvent(ev).catch(() => {})).catch(finish);
  });
  return woken;
}

/** The JSON object a tool of load-lock answered, however Claude Code hands it: text, or the content blocks of MCP. */
function toolAnswer(response: unknown): Record<string, any> | undefined {
  const { content } = (response ?? {}) as { content?: unknown };
  const blocks = Array.isArray(response) ? response : Array.isArray(content) ? content : [{ text: response }];
  for (const block of blocks) {
    try {
      const answer = JSON.parse(block.text);
      if (typeof answer?.state === "string") return answer;
    } catch {
      /* another block, or a failed call */
    }
  }
  return undefined;
}

/**
 * The permits that may be of the session: its own, and those taken for this workspace under an id that somebody chose,
 * of which nothing tells the session.
 */
async function heldFor(c: LLClient, harness: string, agents: string[], cwd: string): Promise<EntrySnapshot[]> {
  const own = heldBy(c, agents, harnessProcess()?.id);
  if (harness === "hermes") return own;
  const [held, { pools }] = await Promise.all([own, c.request<StatusResult>("status", {})]);
  const named = pools.flatMap(({ holders }) => holders).filter((e) => !isDerivedId(e.agentId) && e.cwd && spellings(cwd).some((dir) => sameWorkspace(e.cwd!, dir)));
  return [...held, ...named];
}

/** The tool of each harness that runs a shell command, as its hook names it. */
const SHELL_TOOLS: Record<string, string> = { "claude-code": "Bash", codex: "Bash", hermes: "terminal" };

/** Keeps a heavy command without a permit from starting, or tells of it, as the setting says. The Hermes plugin gets the same answer. */
async function checkBeforeStart(harness: string, input: HookInput, cwd: string): Promise<void> {
  const line = input.tool_input?.command;
  const agents = harness === "hermes" ? (input.agents ?? []) : [agentOf(harness, input.session_id)].filter(Boolean);
  if (input.tool_name !== SHELL_TOOLS[harness] || typeof line !== "string" || !agents.length) return;
  const verdict = await checkCommand(
    line,
    cwd,
    (c) => heldFor(c, harness, agents, cwd),
    (c) => firstHook(c, harness, "check-command", input.session_id, { occurrence: input.tool_use_id }),
    startsInBash(harness),
  );
  if (!verdict) return;
  const answer = verdict.setting === "refuse" ? { permissionDecision: "deny", permissionDecisionReason: verdict.text } : { additionalContext: verdict.text };
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...answer } }) + "\n");
}

/** For the person: no free text of a request. */
function queuedMessage(response: unknown): string | undefined {
  const answer = toolAnswer(response);
  if (answer?.state !== "queued") return undefined;
  const position = Number.isInteger(answer.queue_position) ? ` #${answer.queue_position}` : "";
  const start = answer.entry?.expectedStart;
  return `load-lock: queued${position}${Number.isFinite(start?.at) ? `, ${startText(start, Date.now())}` : ""}`;
}

export async function hookCommand(rest: string[]): Promise<void> {
  const harness = rest[0];
  const event = rest[1];
  if (!harness || !event) {
    process.exit(0); // never break the harness on invocation mistakes
  }
  const input = await readStdin();
  const cwd = input.cwd || input.workspace_roots?.[0] || currentDir();

  switch (`${harness}/${event}`) {
    // ------------------------------------------------------- session starts
    case "claude-code/session-start":
    case "codex/session-start":
    case "codex/subagent-start": {
      // Occurrence = SessionStart source (startup/resume/compact/...): a
      // later compaction must re-inject; duplicates of one firing must not.
      // What the repository declares has a key of its own: a session that goes
      // on in another repository gets the list of that one, and the policy keeps
      // the key it has in every version.
      const declared = cwd && heavyCommandsBrief(cwd);
      const occurrence = input.source ?? input.agent_id;
      const digest = createHash("sha256").update(declared).digest("hex");
      const c = new LLClient({ spawnDaemon: false });
      let machine: string;
      try {
        await c.connect();
        const listIsNew = declared !== "" && (await firstHook(c, harness, "heavy-commands", input.session_id, { occurrence: `${occurrence ?? ""}#${digest}` }));
        if (!(await firstHook(c, harness, event, input.session_id, { occurrence }))) {
          if (listIsNew) process.stdout.write(declared + "\n");
          return;
        }
        machine = await machineBrief(c);
      } catch (err) {
        machine = unreachableBrief(err); // no dedupe possible
      } finally {
        c.close();
      }
      process.stdout.write([startsInBash(harness) ? BASH_POLICY_BRIEF : POLICY_BRIEF, SETUP_HINT, declared, machine].filter(Boolean).join("\n\n") + "\n");
      return;
    }

    // The Hermes plugin asks for this part of its brief alone. Copies up to
    // 1.7.4 answer nothing, as to any event they do not know.
    case "hermes/heavy-commands": {
      const declared = cwd && heavyCommandsBrief(cwd);
      if (declared) process.stdout.write(declared + "\n");
      return;
    }

    // ------------------------------------------------------------- wakeups
    case "claude-code/stop":
    case "codex/stop":
      if (input.stop_hook_active) return; // we already woke once for this stop; do not loop
      return deliverOffer(harness, input.session_id, cwd, (reason) => ({ decision: "block", reason }));

    // Cursor Stop (hooks v1): {"followup_message":...} is auto-submitted by
    // Cursor as the next user message — the documented loop-style idle
    // wakeup. loop_count counts prior stop-hook followups for this
    // conversation (starts at 0) — Cursor's stop_hook_active equivalent.
    case "cursor/stop":
      if ((input.loop_count ?? 0) > 0) return; // already woke once for this conversation; do not loop
      return deliverOffer(
        harness,
        input.conversation_id ?? input.session_id,
        cwd,
        (followup_message) => ({ followup_message }),
      );

    case "claude-code/tell-queued": {
      const systemMessage = queuedMessage(input.tool_response);
      if (systemMessage) process.stdout.write(JSON.stringify({ systemMessage }) + "\n");
      return;
    }

    case "claude-code/check-command":
    case "codex/check-command":
    case "hermes/check-command":
      return checkBeforeStart(harness, input, cwd);

    case "claude-code/session-end":
      if (input.session_id) await endSession(input.session_id);
      return;

    // async + asyncRewake watcher (Claude Code only; Codex async hooks cannot
    // wake an idle session — documented).
    case "claude-code/await-offer":
      process.exit((await awaitOffer(harness, event, input, cwd)) ? 2 : 0);

    default:
      process.exit(0);
  }
}
