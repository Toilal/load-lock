#!/usr/bin/env node
/**
 * load-lock CLI: inspection, recovery, scriptable flows, execution helper.
 *
 * The exit codes are in args.ts, as the help prints them.
 */
import { randomUUID } from "node:crypto";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { LLClient, withClient } from "../shared/client.js";
import { cursorAt } from "../shared/event-cursor.js";
import { type AcquireResult, type AdminListResult, type ErrorCode, type EventsResult, type ExplainJobResult, type ForgetJobResult, type HolderDiag, type JobIdentity, type JobParams, type KeepApartResult, type OwnerEntrySnapshot, type PendingResult, ProtocolError, type RejoinResult, type ReleaseResult, type RpcMethod, type StatsResult, type StatusResult, isUnknownMethod } from "../shared/protocol.js";
import { boundedOpKey, printable, printableJson, printableLines } from "../shared/text.js";
import { waitForTurn, waitForTurnAnswer } from "../shared/wait-turn.js";
import { jobOf, recogniseJob } from "../shared/recognise.js";
import { JobStartError, type PermitJob, startJobUnderPermit, tellStopping } from "../shared/run-job.js";
import { waitForTrackedJob } from "../shared/wait-completion.js";
import { refuseTooHeavy, requestPermit } from "../shared/weight.js";
import { killProcessGroup } from "../shared/transport.js";
import { packageVersion, compareVersions, protocolNote, skewHint } from "../shared/version.js";
import { type BooleanFlag, COMMAND_GROUPS, type Command, EXIT_CODES, type NumberFlag, RUN_EXIT_CODES, type StringFlag, UsageError, describe, findCommand, parseArgs } from "./args.js";
import { doctorReport, formatDoctor } from "./doctor.js";
import { type Outcome, installCommand, pinFrom, uninstallCommand } from "./install.js";
import { ConfigFileError } from "./md-section.js";
import { hookCommand } from "./hook.js";
import { formatExplained, formatStats, shortId } from "./stats.js";
import { ABOVE_FORECAST, autoNote, expectedText, loweredText, runningText, setAsideText } from "../dashboard/view.js";
import { ignoresCapacity } from "../shared/pool-names.js";
import { topCommand } from "./top.js";
import { serviceRestart, serviceStart, serviceStatus, serviceStop, ServiceError } from "./service.js";
import { updateCommand } from "./update.js";
import { applyPlan, formatInventory, formatPlan, inventory, planConverge, selfCopy } from "./setup.js";
import { agentGuidePath, agentGuideText } from "../shared/agent-guide.js";
import { attachCallingShell, attachPid, NoShellError } from "../shared/attach-pid.js";
import { startsInBash } from "../shared/bash-start.js";
import { releaseNote, startText, waitEstimate, waitsForText } from "../shared/next-action.js";
import { harnessGroup, sessionIdentity, type SessionIdentity } from "../shared/identity.js";

// ---------------------------------------------------------------- arg parsing

const args = parseArgs(process.argv.slice(2));
const cmd = args.name ?? "status";
const rest = args.rest;
const S = (k: StringFlag, d = "") => (args.values[k] as string | undefined) ?? d;
const N = (k: NumberFlag) => args.values[k] as number | undefined;
const B = (k: BooleanFlag) => args.values[k] === true;

/** Why `run` does not run its command, as its --status-file says. */
type RunRefusal = ErrorCode | "usage" | "busy" | "queued" | "paused" | "cannot_start" | "interrupted";

let statusFile = cmd === "run" && S("status-file") ? resolve(S("status-file")) : undefined;
let commandStarted = false;
let commandExitCode: number | undefined;
/** What the daemon answered to the start of the command of `run`; undefined until it has. */
let startAnswer: Pick<PermitJob, "warning"> | undefined;
/** Where `run --capture` sends the output of the command, and the process group that writes there. */
let captured: { outputFile: string; pid: number } | undefined;

/** Tells the caller of `run` what became of the command, apart from the output and the exit code, which may be the command's own. */
function reportRun(refusal?: { code: RunRefusal; message: string }): void {
  if (statusFile === undefined) return;
  try {
    writeFileSync(statusFile, printableJson({ started: commandStarted, ...(refusal ?? { exitCode: commandExitCode, ...(startAnswer ? { warning: startAnswer.warning } : { tracked: false }) }), ...captured }) + "\n", { mode: 0o600 });
  } catch (err) {
    process.stderr.write(`load-lock: warning: cannot write the status file: ${(err as Error).message}${captured ? `; the output of the command is in ${captured.outputFile}` : ""}\n`);
  }
}

function fail(msg: string, code = 64, refusal: RunRefusal = code === 64 ? "usage" : "internal"): never {
  reportRun({ code: refusal, message: msg });
  process.stderr.write(`load-lock: ${msg}\n`);
  process.exit(code);
}

function out(v: unknown, human?: () => string): void {
  process.stdout.write((human && !B("json") ? printableLines(human()) : printableJson(v, 2)) + "\n");
}

/** With --json, a file that could not be edited is told on stderr too, for whoever does not read the document. */
function printOutcome({ report, text, manual }: Outcome): void {
  out(report, () => text);
  if (B("json")) for (const m of manual) process.stderr.write(`load-lock: ${printable(m)}\n`);
}

// Session-derived default identity (issue #49): one id per harness session,
// so CLI-driven agents on one machine are told apart. `cli:$USER@$HOSTNAME`
// is the fallback when no session can be found.
let identity: SessionIdentity | undefined;
function sessionId(): SessionIdentity {
  return (identity ??= sessionIdentity({
    fallback: "cli:" + (process.env.USER || "user") + "@" + (process.env.HOSTNAME || "localhost"),
  }));
}

function defaultAgent(): string {
  return sessionId().id;
}

/** The holder and the reason of a request, on one line. */
const holderText = (e: { agentLabel?: string; agentId: string; reason: string }) => printable(`${e.agentLabel || e.agentId} — ${e.reason}`);

/**
 * The permit of `--permit`, else of LOAD_LOCK_PERMIT, which keeps it out of the
 * process arguments. The variable is removed: to call before anything is
 * started, as neither a job nor an auto-spawned daemon may inherit it.
 */
function takePermit(): string | undefined {
  const fromEnv = process.env.LOAD_LOCK_PERMIT;
  delete process.env.LOAD_LOCK_PERMIT;
  const permit = (args.values.permit as string | undefined) ?? fromEnv;
  if (permit === "") fail(`${cmd}: ${args.values.permit === undefined ? "LOAD_LOCK_PERMIT" : "--permit"} is empty`);
  return permit;
}

const requirePermit = (): string => takePermit() ?? fail(`${cmd}: --permit <token> or LOAD_LOCK_PERMIT required`);

/** A held permit, for whoever is about to take it back. */
const holderDiagText = ({ entry, diagnostics }: HolderDiag) => `  ${entry.requestId} [${entry.phase}] ${holderText(entry)}\n    ${diagnostics.note}`;

/** Nothing for the weight of an ordinary request. */
const weightText = (e: { weight: number }) => (e.weight > 1 ? ` (weight ${e.weight})` : "");

const idText = (e: { requestId: string }) => ` [${e.requestId}]`;

/** Who acts: the agent of `--agent`, else the session. */
function caller(): { agentId: string; harness?: string } {
  const named = args.values.agent as string | undefined;
  return named === undefined ? { agentId: defaultAgent(), harness: sessionId().harness } : { agentId: named };
}

/** The session an adapter runs this command for; older copies ignore the variable. */
const callingSession = (): string | undefined => process.env.LOAD_LOCK_SESSION?.trim() || undefined;

/** Readable holder label for a session-derived id (explicit ids label themselves). */
function defaultLabel(): string | undefined {
  if (S("agent")) return undefined;
  const s = sessionId();
  return s.label !== s.id ? s.label : undefined;
}

/** The acquire flags `acquire` and `run` read alike, with what each decides for itself. */
function acquireParams(own: { agentLabel?: string; opKey: string; reason: string; waitMs: number }) {
  return {
    pool: S("pool", "heavy"),
    weight: N("weight"),
    ...caller(),
    labelPrefix: S("label-prefix") || undefined,
    cwd: resolve(S("cwd")),
    subscribeIfBusy: !B("no-queue"),
    ...own,
  };
}

// ---------------------------------------------------------------- help text

const displayName = ({ names: [name, ...aliases] }: Command) => name + (aliases.length ? ` (${aliases.join(", ")})` : "");

/** Grouped one-screen usage, printed by `help`, bare `load-lock`, `--help`/`-h`. */
function usage(): void {
  const lines: string[] = [
    "load-lock — machine-wide heavy-work budget shared by all coding agents",
    "usage: load-lock <command> [flags]        (--json gives JSON where it is listed; <command> -h describes one)",
  ];
  const pad = Math.max(...COMMAND_GROUPS.flatMap((g) => g.items.map((c) => displayName(c).length)));
  for (const g of COMMAND_GROUPS) {
    lines.push("", `${g.title}:`);
    for (const c of g.items) lines.push(`  ${displayName(c).padEnd(pad)} ${describe(c)}`);
  }
  lines.push(
    "",
    "exit codes:",
    ...EXIT_CODES.map(([code, meaning]) => `  ${String(code).padEnd(3)} ${meaning}`),
    `  ${RUN_EXIT_CODES}`,
  );
  process.stdout.write(lines.join("\n") + "\n");
}

/** One line for one command, printed by `help <command>` and `<command> -h`. */
function commandUsage(command: Command): void {
  process.stdout.write(`load-lock ${command.names[0]} — ${describe(command)}\n`);
}

async function main(): Promise<void> {
  const command = findCommand(cmd);
  if (process.argv.length === 2 || (args.help && args.name === undefined)) {
    usage();
    return;
  }
  if (!command) fail(`unknown command "${cmd}" — run "load-lock help" for the list of commands` + (args.error ? ` (${args.error})` : ""));
  if (args.help) {
    commandUsage(command);
    return;
  }
  if (args.error) fail(args.error);
  // `--version` prints this copy's version (same as the `version` command).
  if (B("version")) {
    process.stdout.write(packageVersion() + "\n");
    return;
  }
  switch (cmd) {
    // ------------------------------------------------------------- read-only
    case "status": {
      const r = await withClient((c) => c.request("status", { ...(S("pool") ? { pool: S("pool") } : {}), jobs: true }));
      out(r, () => {
        const lines: string[] = [];
        for (const p of (r as any).pools) {
          lines.push(
            `pool "${printable(p.pool)}": ${ignoresCapacity(p) ? `auto mode, ${setAsideText(p)}` : `${p.used}/${p.capacity} in use`} (held + outstanding offers)` +
              (p.queue.length ? `, ${p.queue.length} queued` : "") +
              (p.paused.length ? `, ${p.paused.length} paused` : ""),
          );
          const note = autoNote(p);
          if (note) lines.push(`  ${note}`);
          for (const h of p.holders) {
            const phase = h.phase === "running_tracked" ? ` [tracked pid ${h.pid ?? "?"}${h.pgid ? "/pgid " + h.pgid : ""}]` : h.phase === "claimed" ? " [claimed, awaiting start]" : h.phase === "running_untracked" ? " [untracked, leased]" : "";
            lines.push(
              `  held: ${holderText(h)} (${Math.round((h.heldFor ?? 0) / 1000)}s)${weightText(h)}${phase}${idText(h)}`,
            );
            if (h.running) lines.push(`    ${runningText(h.running)}`);
            if (h.running?.aboveForecast) lines.push(`    ${ABOVE_FORECAST}`);
            if (h.lowered) lines.push(`    ${loweredText(h.lowered, Date.now())}`);
          }
          for (const o of p.offers) lines.push(`  offer: ${holderText(o)} (expires in ${Math.max(0, Math.round(((o.offerExpiresAt ?? 0) - Date.now()) / 1000))}s)${weightText(o)}${idText(o)}`);
          p.queue.forEach((q: any, i: number) => {
            const tooHeavy = q.weight > Math.max(1, p.capacity) && !ignoresCapacity(p) ? ` (weight ${q.weight}: not admitted before the capacity is raised)` : weightText(q);
            lines.push(`  queued #${i + 1}: ${holderText(q)}${q.expectedStart ? ` (${startText(q.expectedStart, Date.now())})` : ""}${tooHeavy}${idText(q)}`);
            if (p.budget) lines.push(`    ${expectedText(q.forecast)}`);
            if (q.waitsFor) lines.push(`    waits for ${printable(waitsForText(q.waitsFor))}`);
          });
          for (const w of p.paused) lines.push(`  paused: ${holderText(w)} (offer missed or declined; rejoin or cancel it)${weightText(w)}${idText(w)}`);
        }
        for (const w of (r as StatusResult).warnings ?? []) lines.push(`warning: ${w}`);
        const dv = (r as any).daemon?.daemonVersion;
        if (typeof dv === "string" && compareVersions(dv, packageVersion()) < 0) {
          lines.push(
            `note: daemon v${dv} is older than this CLI v${packageVersion()} — ${skewHint((r as any).daemon.sandbox)}`,
          );
        }
        return lines.join("\n");
      });
      return;
    }

    // ------------------------------------------------------------- dashboard
    case "dashboard":
    case "top": {
      // Full-screen live dashboard (read-only, never acquires a permit).
      // Falls back to a single rendered frame when stdout is not a
      // TTY (or with --once).
      await topCommand({ once: B("once") });
      return;
    }

    case "help": {
      // `load-lock help` — grouped one-screen usage. `help <command>` is
      // the optional per-command form: just that command's one-liner.
      const topic = rest[0];
      if (topic === undefined) {
        usage();
        return;
      }
      const item = findCommand(topic);
      if (!item) fail(`help: unknown command "${topic}" — run "load-lock help" for the full list`);
      commandUsage(item);
      return;
    }

    case "inspect":
    case "machine":
      out(await withClient((c) => c.request("inspect", {})));
      return;
    case "get-config":
    case "config":
      out(await withClient((c) => c.request("get_config", {})));
      return;

    // CAS config update: --expected-version is optional for operator
    // convenience (the current version is fetched and used atomically in
    // the same connection); pass it explicitly to guard against concurrent
    // changes. All changes require --reason; the author defaults to the
    // CLI identity.
    case "configure": {
      const reason = S("reason") || fail("configure: --reason is required (changes are persisted with rationale)");
      const author = S("author", defaultAgent());
      const capacity = N("capacity");
      if (B("remove") && !S("pool")) fail("configure: --remove needs the --pool to remove");
      const mode = args.values.mode as string | undefined;
      if (B("remove") && (capacity !== undefined || mode !== undefined || B("create"))) fail("configure: --remove goes with neither --capacity, --mode nor --create");
      if (B("create") && !(S("pool") && capacity !== undefined)) fail("configure: --create needs the --pool to create and its --capacity");
      for (const name of ["sample-footprint", "lower-priority"] as const) if (!["", "on", "off"].includes(S(name))) fail(`configure: --${name} is on or off`);
      await withClient(async (c) => {
        let expected = N("expected-version") ?? -1;
        if (expected < 0) expected = ((await c.request("get_config", {})) as any).config.version;
        const changes: Record<string, unknown> = {};
        if (capacity !== undefined || mode !== undefined) changes.pools = { [S("pool", "heavy")]: { capacity, mode, ...(B("create") ? { create: true } : {}) } };
        if (B("remove")) changes.pools = { [S("pool")]: { remove: true } };
        const settings = {
          offerTimeoutMs: N("offer-timeout-ms"),
          maxWaitMs: N("max-wait-ms"),
          maxTurnWaitMs: N("max-turn-wait-ms"),
          startTimeoutMs: N("start-timeout-ms"),
          untrackedLeaseMs: N("untracked-lease-ms"),
        };
        for (const [key, value] of Object.entries(settings)) if (value !== undefined) changes[key] = value;
        for (const [key, value] of Object.entries({ sampleFootprint: S("sample-footprint"), lowerPriority: S("lower-priority") })) if (value) changes[key] = value === "on";
        if (S("heavy-commands")) changes.heavyCommands = S("heavy-commands");
        if (S("heavy-work-heuristic")) changes.guidance = { heavyWorkHeuristic: S("heavy-work-heuristic") };
        if (!Object.keys(changes).length) fail("configure: no changes given (--capacity, --mode, --remove, --offer-timeout-ms, --max-wait-ms, --max-turn-wait-ms, --start-timeout-ms, --untracked-lease-ms, --sample-footprint, --lower-priority, --heavy-commands, --heavy-work-heuristic)");
        out(await c.request("configure", { expectedVersion: expected, changes, reason, author }));
      });
      return;
    }

    case "pending": {
      const r = await withClient((c) => c.request("pending", caller()));
      out(r);
      return;
    }

    case "stats": {
      const daemon = await serviceStatus();
      if (!daemon.running) {
        out({ running: daemon.running, socket: daemon.socket, reason: daemon.reason }, () => `load-lock: nothing to show, the stats are given by the daemon, which keeps what it learnt of the jobs: ${daemon.reason}`);
        process.exitCode = 69;
        return;
      }
      const r = await withClient((c) => c.request<StatsResult>("stats", {}), { spawnDaemon: false }).catch((err) => refuseOlder(err, "keeps no stats", daemon.hello));
      out(r, () => formatStats(r, Date.now(), process.stdout.columns || 100));
      return;
    }

    case "explain": {
      const asked = askedJob();
      const { job } = asked;
      if (B("apart")) {
        if (!job) fail("explain: --apart needs the command, between quotes: an id stands for all the commands of a job");
        const r = await learnt<KeepApartResult>("keep_apart", { job });
        out({ ...r, recognised: job }, () => `load-lock: ${r.apartNow ? "kept apart from now on" : "already kept apart"}: ${r.learnt.job.name} [${shortId(r.learnt)}]; to have it learnt with the others again, without its past runs: load-lock forget ${shortId(r.learnt)}`);
        return;
      }
      const r = await learnt<ExplainJobResult>("explain_job", asked);
      out({ ...r, ...(job ? { recognised: job } : {}) }, () => formatExplained(r, job, Date.now()));
      return;
    }

    case "forget": {
      if (B("all") && rest[0] !== undefined) fail("forget: --all goes with neither a command nor an id");
      const { forgotten } = await learnt<ForgetJobResult>("forget_job", B("all") ? { all: true } : askedJob());
      out({ forgotten }, () => `load-lock: ${forgotten} job${forgotten === 1 ? "" : "s"} forgotten`);
      return;
    }

    case "events": {
      const agentId = S("agent") || undefined;
      const pull = (c: LLClient): Promise<EventsResult> =>
        c.request("events", { sinceEventId: N("since") ?? 0, epoch: N("epoch"), agentId });
      if (B("follow")) {
        const c = new LLClient();
        const print = (ev: object): void => void process.stdout.write(printableJson({ ...ev, event: true }) + "\n");
        c.onDisconnect(() => process.stderr.write("load-lock: daemon connection lost, reconnecting\n"));
        const backlog = await pull(c);
        if (backlog.truncated) process.stderr.write("load-lock: older events were left out\n");
        backlog.events.forEach(print);
        await c.watch(agentId ?? "*", print, { after: cursorAt(backlog) });
        await new Promise<void>(() => {});
      }
      out(await withClient(pull));
      return;
    }

    // ------------------------------------------------------ permit operations
    case "acquire": {
      const r = await withClient((c) =>
        requestPermit(
          c,
          {
            ...acquireParams({
              agentLabel: S("label") || defaultLabel(),
              opKey: S("op-key") || fail("acquire: --op-key is required"),
              reason: S("reason") || fail("acquire: --reason is required"),
              waitMs: N("wait-ms") ?? 0,
            }),
            job: jobOf(S("command"), resolve(S("cwd"))),
            session: callingSession(),
          },
        ),
      );
      out({ ...r, waits_for: waitsForOf(r), estimate: estimateOf(r) });
      if (r.state !== "granted") process.exit(68);
      refuseRunning("acquire", r.entry);
      return;
    }

    case "claim": {
      const token = S("offer") || fail("claim: --offer <token> required");
      const r = await withClient((c) => c.request("claim", { offerToken: token, ...caller() }));
      out({ state: "granted", ...r });
      return;
    }

    case "release": {
      const token = requirePermit();
      const r = await withClient((c) => c.request("release", { permitToken: token, outcome: S("outcome") || undefined, reason: S("reason") || undefined }));
      out({ ...r, note: releaseNote(r, startsInBash()) });
      return;
    }

    case "cancel": {
      const id = S("id") || fail("cancel: --id <request-id> required");
      const endedSession = args.values["ended-session"] as string | undefined;
      if (endedSession?.trim() === "") fail("cancel: --ended-session is empty");
      const r = await withClient((c) => c.request("cancel", { requestId: id, ...caller(), admin: B("admin"), endedSession }));
      out(r);
      return;
    }

    // Explicit decline: named counterpart of an ignored offer, for agents
    // that want to hand capacity to the next waiter immediately (the same
    // daemon op the decline MCP tool uses).
    case "decline": {
      const token = S("offer") || fail("decline: --offer <token> required");
      out(await withClient((c) => c.request("decline", { offerToken: token })));
      return;
    }

    case "rejoin": {
      const id = S("id") || fail("rejoin: --id <request-id> required");
      const r = await withClient((c) => c.request<RejoinResult>("rejoin", { requestId: id, ...caller(), session: callingSession() }));
      out({ ...r, waits_for: waitsForOf(r), estimate: waitEstimate(r) });
      return;
    }

    case "mark-started": {
      const token = requirePermit();
      out(await withClient((c) => c.request("mark_started", { permitToken: token })));
      return;
    }

    case "mark-stopping": {
      const token = requirePermit();
      out(await withClient((c) => c.request("job_stopping", { permitToken: token }), { spawnDaemon: false }));
      return;
    }

    case "attach-pid": {
      const token = requirePermit();
      const pid = N("pid");
      if (pid === 0) fail("attach-pid: --pid must be the id of a process");
      const job = jobOf(S("command"), process.cwd());
      const attach = (c: LLClient) => (pid === undefined ? attachCallingShell(c, token, job) : attachPid(c, token, pid, [harnessGroup()], job));
      out(
        await withClient(attach).catch((err) => {
          if (err instanceof NoShellError) fail(`attach-pid: ${err.message}`);
          throw err;
        }),
      );
      return;
    }

    // Adapter heartbeat: renews the untracked-permit lease of this agent and
    // records liveness, exactly like the MCP server's and OpenCode plugin's
    // automatic heartbeats. Long-lived adapters (e.g. the Hermes plugin)
    // call this periodically so their sessions' mark_started permits
    // survive; a dead adapter lets the lease lapse and the daemon reclaims.
    // It starts no daemon: one that starts gives the leases afresh.
    case "heartbeat": {
      out(await withClient((c) => c.request("heartbeat", caller()), { spawnDaemon: false }));
      return;
    }

    // ------------------------------------------------------- wait (offer -> permit / job -> done)
    case "wait": {
      // Two honest bounded sleeps sharing one command:
      //   --id  : queue phase — watches a queued request, auto-claims the
      //           offer when capacity reaches it, prints the permit token.
      //   --job : execution phase — sleeps until the daemon-tracked job for
      //           that request-id finishes (liveness sweep wake; the permit
      //           is released before you are woken). Structured result on
      //           every path; still_running = checkpoint, call again.
      // Both share the exact implementations with the MCP tools and the
      // OpenCode plugin (src/shared/wait-turn.ts / wait-completion.ts).
      const timeoutMs = N("timeout") ?? 600_000;
      const c = new LLClient();
      await c.connect();
      try {
        const job = S("job");
        if (job) {
          const r = await waitForTrackedJob({ client: c, requestId: job, timeoutMs, inBash: startsInBash() });
          out({
            state: r.state,
            cause: r.cause,
            request_id: r.requestId ?? job,
            exit_code: r.exitCode,
            duration_ms: r.durationMs,
            permit_released: r.permitReleased,
            waited_ms: r.waitedMs,
            effective_wait_ms: r.effectiveWaitMs,
            started_at: r.startedAt,
            next_action: r.nextAction,
            detail: r.detail ?? r.nextAction,
          });
          if (r.state === "finished") return;
          if (r.state === "still_running") fail(`wait: job still running after ${r.waitedMs}ms (checkpoint — call again)`, 68);
          fail(`wait: job is ${r.state.replace(/_/g, " ")} — ${r.nextAction}`, 69);
        }
        const id = S("id") || fail("wait: --id <request-id> (queue wait) or --job <request-id> (job wait) required");
        const r = await waitForTurn({ client: c, ...caller(), requestId: id, timeoutMs, agentOption, inBash: startsInBash() });
        // Hermes plugins up to 1.7.4 look for the advice in `detail`.
        out({ ...waitForTurnAnswer(r), detail: r.detail ?? r.nextAction });
        if (r.state === "granted" && r.entry?.permitToken) return refuseRunning("wait", r.entry);
        if (r.state === "still_queued") fail(`wait: still queued (position ${r.queuePosition ?? "?"}) after ${r.waitedMs}ms`, 68);
        if (r.ownerAgentId !== undefined) fail(`wait: ${printable(r.nextAction)}`, 69);
        fail(`wait: request is ${r.state.replace("_", " ")} — ${r.nextAction}`, 69);
      } finally {
        c.close();
      }
    }

    // ----------------------------------------------------------- run helper
    case "run": {
      if (rest.length === 0) fail("run: missing command: load-lock run [flags] -- <cmd>");
      if (args.values["status-file"] === "") fail("run: --status-file is empty");
      if (statusFile !== undefined) {
        try {
          // Writing to a pipe waits for its reader, with the command already running.
          if (statSync(statusFile, { throwIfNoEntry: false })?.isFile() === false) throw new Error(`${statusFile} is not a regular file`);
          writeFileSync(statusFile, "", { mode: 0o600 });
        } catch (err) {
          statusFile = undefined;
          fail(`run: cannot write --status-file: ${(err as Error).message}`);
        }
      }
      if (B("capture") && statusFile === undefined) fail("run: --capture needs --status-file <file>, which names the file of the output");
      const permit = takePermit();
      if (permit !== undefined && N("weight") !== undefined) {
        fail(`run: --weight goes with the request of a permit, and the one of ${args.values.permit === undefined ? "LOAD_LOCK_PERMIT" : "--permit"} has its weight already`);
      }
      await runWithPermit(rest, permit);
      return;
    }

    // --------------------------------------------------------------- service
    case "service": {
      const sub = rest[0] ?? "status";
      const phase = (e: unknown): never => {
        if (e instanceof ServiceError) fail(e.message, e.exitCode);
        throw e;
      };
      if (sub === "stop") {
        // Hardened stop: SIGTERM → bounded wait → SIGKILL → verified-free
        // endpoint; crash leftovers cleaned either way.
        process.stdout.write(`load-lock: ${await serviceStop(N("timeout") ?? 5000).catch(phase)}\n`);
        return;
      }
      if (sub === "start") {
        // Connecting auto-spawns a detached daemon (see shared/client.ts);
        // hello confirms it is up. Refusals name the conflicting pid.
        process.stdout.write(`load-lock: ${await serviceStart(N("timeout") ?? 10_000).catch(phase)}\n`);
        return;
      }
      if (sub === "restart") {
        // Hardened stop, then honest start — both phases reported; a
        // failure names the phase and reason (issue #38).
        const r = await serviceRestart(N("timeout") ?? 5000, 10_000).catch(phase);
        process.stdout.write(`load-lock: ${r.stop}\nload-lock: ${r.start}\n`);
        return;
      }
      if (sub === "status") {
        const status = await serviceStatus();
        if (!status.running) {
          out({ running: status.running, socket: status.socket, reason: status.reason }, () => `load-lock: ${status.reason}`);
          process.exitCode = 69;
          return;
        }
        const r = status.hello;
        out({ running: true, ...r }, () => {
          let line = `load-lock daemon: pid ${r.pid}, protocol v${r.protocolVersion}, config version ${r.configVersion}`;
          if (typeof r.daemonVersion === "string") {
            line += `, daemon v${r.daemonVersion}`;
            const installed = packageVersion();
            if (compareVersions(r.daemonVersion, installed) < 0) {
              line += ` — older than this CLI v${installed}; ${skewHint(r.sandbox)}`;
            }
          } else {
            line += ` — pre-handshake daemon (no version report); \`load-lock service stop\` then any command restarts it on current code`;
          }
          const protocol = protocolNote(r.protocolVersion);
          return protocol ? `${line}\nnote: ${protocol}` : line;
        });
        return;
      }
      fail(`service: unknown subcommand "${sub}" (use start | stop | restart | status)`);
      return;
    }

    // ---------------------------------------------------------------- update
    case "update": {
      // issue #38: registry check → classify self → apply via the detected
      // package manager (or refuse honestly) → `service restart` on
      // success. Exit code comes from updateCommand (1 = update available
      // under --check; 70 = failure/refusal in apply mode).
      const code = await updateCommand({ check: B("check"), json: B("json") });
      if (code !== 0) process.exit(code);
      return;
    }

    case "version":
      process.stdout.write(packageVersion() + "\n");
      return;

    case "doctor": {
      const report = await doctorReport();
      out(report, () => formatDoctor(report));
      if (!report.hello) process.exitCode = 69;
      return;
    }

    case "recover": {
      const sub = rest[0] ?? "list";
      if (sub === "list" || sub === "orphans") {
        const r = await withClient((c) => c.request<AdminListResult>("admin_list", {}));
        out(r, () => (r.holders.length ? "load-lock: held permits (recovery diagnostics)\n" + r.holders.map(holderDiagText).join("\n") : "load-lock: no held permits"));
        return;
      }
      if (sub === "force-release") {
        const id = S("id") || fail("recover force-release: --id required");
        await withClient(async (c) => {
          const { holders } = await c.request<AdminListResult>("admin_list", {});
          const holder = holders.find((h) => h.entry.requestId === id);
          if (holder && !B("json")) out(holder, () => `load-lock: force-releasing\n${holderDiagText(holder)}`);
          await c.request("admin_release", { requestId: id });
          out({ released: id, holder }, () => `load-lock: force-released ${id}`);
        });
        return;
      }
      fail(`recover: unknown subcommand "${sub}"`);
      return;
    }

    // ------------------------------------------------------------- installer
    case "install": {
      printOutcome(
        await installCommand({
          harness: S("harness"),
          project: S("project", process.cwd()),
          legacy: B("legacy"),
          pin: pinFrom(args.values.pin as string | undefined),
        }),
      );
      return;
    }
    case "uninstall": {
      const outcome = await uninstallCommand({ harness: S("harness"), project: S("project", process.cwd()) });
      printOutcome(outcome);
      if (!outcome.complete) process.exitCode = 65;
      return;
    }

    case "setup": {
      const project = S("project", process.cwd());
      const inv = inventory({ project });
      const plan = planConverge(inv, selfCopy());
      if (!B("yes")) {
        out({ inventory: inv, plan }, () => formatInventory(inv) + "\n" + formatPlan(plan));
        return;
      }
      const applied = await applyPlan(inv, plan, { project });
      const after = inventory({ project });
      out({ inventory: after, plan, applied: applied.done, failed: applied.failed }, () => formatInventory(after) + "\n" + formatPlan(plan, applied));
      if (applied.failed.length) process.exitCode = 65;
      return;
    }

    // ------------------------------------------------------------------ hooks
    case "hook":
      await hookCommand(rest);
      return;

    // ------------------------------------------------------------ mcp server
    // Same server as the `load-lock-mcp` bin, reachable through the default
    // `load-lock` bin so `npx -y @aron98/load-lock@<pin> mcp` works (ACE, #65).
    // Imported lazily: other commands never load the MCP SDK.
    case "mcp": {
      const { runStdioMcp } = await import("../mcp/server.js");
      await runStdioMcp();
      return;
    }

    case "agent-guide": {
      if (!existsSync(agentGuidePath())) fail(`this copy of load-lock has no guide at ${agentGuidePath()}`, 70);
      process.stdout.write(agentGuideText());
      return;
    }

    default:
      fail(`unknown command "${cmd}" — run "load-lock help" for the list of commands`);
  }
}

// ------------------------------------------------------------------ run helper

const estimateOf = (r: AcquireResult): string | undefined => (r.state === "queued" ? waitEstimate(r) : undefined);

const waitsForOf = ({ entry }: AcquireResult | RejoinResult): string | undefined => entry?.waitsFor && waitsForText(entry.waitsFor);

/** The command as others see it and the daemon writes it, without a value that may be secret: one that has some is told from the others by an id. */
const describeCommand = (job: JobIdentity | undefined): string => (job ? job.job.name + (job.job.name.includes("…") ? ` #${job.job.id.slice(0, 6)}` : "") : "a command");

/** The job that `explain` and `forget` are given, by its id or by its command. */
function askedJob(): JobParams {
  const word = rest[0]?.trim() || fail(`${cmd}: give a command between quotes, or the id of a job in load-lock stats`);
  if (/^[0-9a-f]{6,16}$/.test(word)) return { id: word };
  return { job: recogniseJob(word, resolve(S("cwd"))) };
}

async function learnt<T>(method: RpcMethod, params: object): Promise<T> {
  const daemon = await serviceStatus();
  if (!daemon.running) fail(`${cmd}: the daemon keeps what it learnt of the jobs: ${daemon.reason}`, 69);
  return withClient((c) => c.request<T>(method, { ...params }), { spawnDaemon: false }).catch((err) => refuseOlder(err, "learns no jobs", daemon.hello));
}

/** Rethrows `err`, unless it says that the daemon lacks the method. */
function refuseOlder(err: unknown, lack: string, { daemonVersion, sandbox }: { daemonVersion?: string; sandbox?: boolean }): never {
  if (!isUnknownMethod(err)) throw err;
  fail(`${cmd}: the daemon${daemonVersion ? ` v${printable(daemonVersion)}` : ""} ${lack} and must be updated: ${skewHint(sandbox)}`, PROTOCOL_EXIT.unknown_method);
}

/** How long giving a request or a permit back may delay the exit. */
const GIVE_BACK_MS = 3_000;

/**
 * `load-lock run [--permit TOKEN | acquire flags] [--] cmd...`, the token also
 * taken from LOAD_LOCK_PERMIT, which keeps it out of the process arguments.
 *
 * Owns the process lifecycle: acquires (or uses a claimed permit), spawns the
 * job in its own process group, atomically associates it with the permit,
 * waits, and releases with the job's outcome. The job outliving the helper
 * (helper killed, session gone) is safe: the daemon watches the process
 * group and releases the permit when the job actually exits. The permit is
 * NOT released merely because a background-task id was returned — only on
 * real process exit.
 *
 * A run whose command does not start gives back the permit it was granted and
 * cancels its request, except one that `--op-key` names: that one may be older
 * than the run, keeps its place, and the output tells how to follow it.
 *
 * The command is not told of `--status-file`: what the file says is the run's.
 */
async function runWithPermit(jobArgv: string[], givenPermit: string | undefined): Promise<void> {
  const recognised = jobOf(shellLineOrArgv(jobArgv), resolve(S("cwd")));
  const described = describeCommand(recognised);
  const client = new LLClient();
  let asked: AskedRequest | undefined;
  let pid: number | undefined;
  let permitToken = givenPermit;
  let stopping: Promise<never> | undefined;

  const giveBack = async (): Promise<GivenBack> =>
    asked ? Promise.race([giveBackRequest(client, asked), delay(GIVE_BACK_MS, "unknown" as const)]) : "nothing left";
  /** A step before the command runs: once a signal is stopping the run, nothing follows it. */
  const step = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } finally {
      if (stopping) await stopping;
    }
  };
  const onSignal = (signal: "SIGTERM" | "SIGINT") => {
    if (pid !== undefined) {
      if (permitToken) tellStopping(client, permitToken);
      killProcessGroup(pid, signal);
      return;
    }
    stopping ??= giveBack().then((left) => {
      const code = 128 + constants.signals[signal];
      if (left !== "nothing left" && !commandStarted) fail(whatIsLeft(left, asked!.agentId), code, "interrupted");
      reportRun({ code: "interrupted", message: `${signal} received; the command ${commandStarted ? "had started and was killed" : "was not started"}` });
      process.exit(code);
    });
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  // A message that nobody reads any more must not end the run before the permit is released.
  process.stderr.on("error", () => {});

  try {
    await step(client.connect());
    if (!permitToken) {
      const named = S("op-key") !== "";
      const request = {
        ...acquireParams({
          agentLabel: S("label") || "load-lock run",
          opKey: S("op-key") || `run/${described}/${Date.now()}-${process.pid}`,
          reason: S("reason") || described,
          waitMs: B("no-queue") ? 0 : (N("wait-ms") ?? 5_000),
        }),
        job: recognised,
        session: `run/${randomUUID()}`,
        unnamed: !named,
      };
      await step(refuseTooHeavy(client, request));
      asked = { ...request, at: Date.now() };
      let acquired: AcquireResult;
      try {
        acquired = await step(client.request<AcquireResult>("acquire", request));
      } catch (err) {
        if (!(err instanceof ProtocolError && err.code === "unavailable")) throw err;
        const left = await giveBack();
        fail(`${err.message}\n${whatIsLeft(left, asked.agentId)}`, 70, err.code);
      }
      if (acquired.state === "denied") fail(`run: pool "${request.pool}" is busy and --no-queue was given; the command was not started`, 68, "busy");
      const { entry } = acquired;
      if (request.weight !== undefined && entry.weight !== request.weight) {
        process.stderr.write(`load-lock: run: request ${entry.requestId} of this --op-key keeps its weight of ${entry.weight}, --weight ${request.weight} does not change it\n`);
      }
      if (acquired.state !== "granted") {
        const waiting = entry.state === "paused" ? "paused" : "queued";
        if (!asked.unnamed) fail([notGranted(entry), entry.waitsFor && `It waits for ${waitsForText(entry.waitsFor)}`, estimateOf(acquired)].filter(Boolean).join("\n"), 68, waiting);
        const left = await step(giveBack());
        fail(
          left === "nothing left"
            ? `run: pool "${request.pool}" is busy; the command was not started and its request was cancelled. Give it an --op-key <key> to keep its place in the queue and be told how to wait for its turn`
            : `${notGranted(entry)}\n  or cancel it: load-lock cancel --id ${entry.requestId}${agentFlag(entry)}`,
          68,
          left === "nothing left" ? "busy" : waiting,
        );
      }
      if (entry.phase !== "claimed") fail(`permit already in use: request ${entry.requestId} has the same --op-key and is ${entry.phase}; the command was not started; ${untilItEnds(entry)}`, 69, "wrong_state");
      permitToken = entry.permitToken!;
    }

    let job: PermitJob;
    try {
      job = await step(
        startJobUnderPermit(client, permitToken, shellLineOrArgv(jobArgv), {
          cwd: resolve(S("cwd")),
          stdio: B("capture") ? "file" : "inherit",
          givenUp: asked && givenUpBy(asked),
          onSpawn: (started, outputFile) => {
            pid = started;
            if (outputFile !== undefined) captured = { outputFile, pid };
            commandStarted = true;
            reportRun();
            if (stopping) killProcessGroup(started, "SIGKILL");
          },
          onExit: (code) => {
            commandExitCode = code;
            reportRun();
          },
        }),
      );
    } catch (err) {
      const left = await giveBack();
      if (err instanceof JobStartError) {
        const cannotStart = err.code === "cannot_start";
        fail(cannotStart && typeof left === "object" ? `${err.message}\n${whatIsLeft(left, asked!.agentId)}` : err.message, cannotStart ? 127 : 69, err.code);
      }
      throw err;
    }
    startAnswer = { warning: job.warning };
    reportRun();
    if (job.warning) process.stderr.write(`load-lock: warning: ${job.warning}\n`);
    const code = await job.exitPromise;
    statusFile = undefined;
    await job.releasePromise;
    if (job.signal) process.stderr.write(`load-lock: command killed by ${job.signal}\n`);
    if (job.heldByBackground) {
      process.stderr.write(
        `load-lock: permit still held by background processes of the command (request ${job.requestId}, process group ${job.pid}); it is released when they end\n`,
      );
    }
    if (job.releaseError) {
      process.stderr.write(
        `load-lock: warning: the command ended but its permit could not be released (request ${job.requestId}: ${job.releaseError.message}); the daemon releases it once it sees that the command has ended\n`,
      );
    }
    process.exit(code ?? 1);
  } finally {
    client.close();
  }
}

/** A single argument is a shell command line; several are an argv, executed as is so quoting survives. */
const shellLineOrArgv = (jobArgv: string[]) => (jobArgv.length === 1 ? jobArgv[0] : jobArgv);

/** A request of `run`, asked for `at` that time: `unnamed` without `--op-key`, made for a `session` of this run alone. */
interface AskedRequest {
  agentId: string;
  opKey: string;
  unnamed: boolean;
  session: string;
  at: number;
}

/** Lets the daemon keep a permit that another call of the same `--op-key` was told of. */
const givenUpBy = ({ unnamed, session }: AskedRequest) => (unnamed ? undefined : { givenUp: true, session });

/** What remains of a request given back: the one kept, waiting or held, or no answer from the daemon. */
type GivenBack = "nothing left" | "unknown" | (OwnerEntrySnapshot & { usedByAnother?: true });

/**
 * Cancels a request nobody else can name, and gives up a permit granted since
 * the run asked, if nothing started under it: one of an `--op-key` is released
 * only when no other call has it, and offered again when one still waits. The client gives back what an
 * `acquire` that timed out obtains: a request is named once that is over.
 */
async function giveBackRequest(client: LLClient, asked: AskedRequest): Promise<GivenBack> {
  const { agentId, opKey, unnamed, at } = asked;
  const find = async (): Promise<OwnerEntrySnapshot | undefined> => {
    const { offers, queue, paused, held } = await client.request<PendingResult>("pending", { agentId });
    return [...offers, ...queue, ...paused, ...held].find((e) => e.opKey === opKey || e.opKey === boundedOpKey(opKey));
  };
  // A request may turn into an offer or a permit between the look and the cancel.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await client.givenBack();
      const entry = await find();
      if (!entry) return "nothing left";
      if (entry.state !== "held") {
        if (!unnamed && client.givingBack()) continue;
        if (!unnamed) return entry;
        await client.request("cancel", { requestId: entry.requestId, agentId });
      } else if (entry.phase === "claimed" && entry.since >= at) {
        const { releasedNow } = await client.request<ReleaseResult>("release", {
          permitToken: entry.permitToken,
          reason: "given back: no command started under it",
          unused: true,
          ...givenUpBy(asked),
        });
        if (releasedNow) return "nothing left";
        const kept = await find();
        if (!kept) return "nothing left";
        return kept.state === "held" ? { ...kept, usedByAnother: true } : kept;
      } else return entry;
      return "nothing left";
    } catch {
      /* looked up again */
    }
  }
  return "unknown";
}

const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const agentOption = (agentId: string) => `--agent ${quoted(agentId)}`;

/** Names the owner of the request: a command run from another process may derive another id. */
const agentFlag = (entry: OwnerEntrySnapshot) => ` ${agentOption(entry.agentId)}`;

/** The `--cwd` given to this command, for the commands its output suggests. */
const cwdFlag = () => (S("cwd") ? ` --cwd ${quoted(resolve(S("cwd")))}` : "");

/** How to start the command once its request has a permit, where the caller starts its work (bash-start.ts). */
const underPermit = () =>
  startsInBash() ? `with the Bash tool: load-lock attach-pid --permit <permit_token> &&${S("cwd") ? ` cd ${quoted(resolve(S("cwd")))} &&` : ""} <cmd>` : `load-lock run --permit <permit_token>${cwdFlag()} -- <cmd>`;

/** What to do about a request that waits for its turn, or missed it. */
function notGranted(entry: OwnerEntrySnapshot): string {
  const id = entry.requestId;
  const paused = entry.state === "paused";
  return [
    paused
      ? `request ${id} is paused: its offer expired or was declined; the command was not started. Put it back in the queue, then sleep until its turn:`
      : entry.state === "offered"
      ? `request ${id} has an offer; the command was not started. Claim it, then run the command under the permit it prints:`
      : `queued at position ${entry.position ?? "?"} (request ${id}); the command was not started. Sleep until its turn, then run the command under the permit it prints:`,
    ...(paused ? [`  load-lock rejoin --id ${id}${agentFlag(entry)}`] : []),
    `  load-lock wait --id ${id}${agentFlag(entry)}`,
    `  ${underPermit()}`,
  ].join("\n");
}

/** What to do about the request of a run that started nothing. */
function whatIsLeft(entry: GivenBack, agentId: string): string {
  if (entry === "nothing left") return "the command was not started and nothing is left of its request in the queue: run it again";
  if (entry === "unknown") return `the command was not started and the state of its request is unknown. Look it up: load-lock pending ${agentOption(agentId)}`;
  if (entry.state !== "held") return notGranted(entry);
  if (entry.phase !== "claimed") return `the command was not started; ${alreadyRuns(entry)}`;
  if (entry.usedByAnother) {
    return `the command was not started; the permit of its --op-key (request ${entry.requestId}) stays, as another call may use it. Look it up before running it again: load-lock pending${agentFlag(entry)}`;
  }
  return `the command was not started; the permit already held for its --op-key (request ${entry.requestId}) stays: run it again to use it`;
}

const alreadyRuns = (entry: OwnerEntrySnapshot) =>
  `the work of request ${entry.requestId} already runs (${entry.phase}): do not start it again; ${untilItEnds(entry)}`;

/** Ends `command` when the permit it was given is that of a work already running. */
function refuseRunning(command: string, entry: OwnerEntrySnapshot): void {
  if (entry.phase !== "claimed") fail(`${command}: ${alreadyRuns(entry)}`, 69);
}

/** What to do about a permit whose work already runs. */
function untilItEnds(entry: OwnerEntrySnapshot): string {
  return entry.phase === "running_tracked"
    ? `sleep until it finishes: load-lock wait --job ${entry.requestId}`
    : `release it once its work is done: load-lock pending${agentFlag(entry)} shows its permit token`;
}

const PROTOCOL_EXIT: Record<ErrorCode, number> = {
  invalid: 65,
  not_found: 65,
  version_conflict: 65,
  unknown_method: 65,
  offer_expired: 69,
  stale_token: 69,
  wrong_state: 69,
  denied: 69,
  unavailable: 70,
  internal: 70,
};

main().catch((e) => {
  if (e instanceof ProtocolError) fail(e.message, PROTOCOL_EXIT[e.code] ?? 65, e.code);
  if (e instanceof UsageError) fail(e.message);
  if (e instanceof ConfigFileError) fail(e.message, 65);
  fail((e as Error)?.stack ?? String(e), 70);
});
