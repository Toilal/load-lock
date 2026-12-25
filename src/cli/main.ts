#!/usr/bin/env node
/**
 * load-lock CLI: inspection, recovery, scriptable flows, execution helper.
 *
 * Exit codes: 0 ok; 1 update available (`update --check`); 64 usage; 65
 * protocol/data error, config file left as it is; 68 not granted (queued, paused, denied); 69
 * offer/claim failed; 70 internal.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { LLClient, answeringSocket, withClient } from "../shared/client.js";
import { cursorAt } from "../shared/event-cursor.js";
import { type AcquireResult, type EventsResult, type OwnerEntrySnapshot, type PendingResult, ProtocolError, type StatusResult } from "../shared/protocol.js";
import { MAX_REASON, boundedOpKey, printable, printableJson, printableLines } from "../shared/text.js";
import { waitForTurn, waitForTurnAnswer } from "../shared/wait-turn.js";
import { JobStartError, type PermitJob, startJobUnderPermit } from "../shared/run-job.js";
import { waitForTrackedJob } from "../shared/wait-completion.js";
import { stateDir, stateFileProblems } from "../core/persist.js";
import { loadRuntimes, readDaemonInfo } from "../shared/runtimes.js";
import { isWindows, probeTransport, killProcessGroup } from "../shared/transport.js";
import { packageVersion, compareVersions, protocolNote, skewHint } from "../shared/version.js";
import { type BooleanFlag, COMMAND_GROUPS, type Command, type NumberFlag, type StringFlag, UsageError, describe, findCommand, parseArgs } from "./args.js";
import { findInstalledCopies } from "./copies.js";
import { type Outcome, installCommand, pinFrom, uninstallCommand } from "./install.js";
import { ConfigFileError } from "./md-section.js";
import { hookCommand } from "./hook.js";
import { topCommand } from "./top.js";
import { awaitDaemonUpgraded, serviceRestart, serviceStart, serviceStop, ServiceError } from "./service.js";
import { updateCommand } from "./update.js";
import { applyPlan, claudeCodeMode, formatInventory, formatPlan, inventory, inventoryHarness, planConverge, selfCopy } from "./setup.js";
import { agentGuidePath, agentGuideText } from "../shared/agent-guide.js";
import { attachPid } from "../shared/attach-pid.js";
import { releaseNote } from "../shared/next-action.js";
import { harnessGroup, sessionIdentity, type SessionIdentity } from "../shared/identity.js";

// ---------------------------------------------------------------- arg parsing

const args = parseArgs(process.argv.slice(2));
const cmd = args.name ?? "status";
const rest = args.rest;
const S = (k: StringFlag, d = "") => (args.values[k] as string | undefined) ?? d;
const N = (k: NumberFlag) => args.values[k] as number | undefined;
const B = (k: BooleanFlag) => args.values[k] === true;

function fail(msg: string, code = 64): never {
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
// so CLI-driven agents on one machine no longer share `cli:$USER@$HOSTNAME`
// (that remains the fallback when no session can be found).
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

/** Who acts: the agent of `--agent`, else the session. */
function caller(): { agentId: string; harness?: string } {
  const named = args.values.agent as string | undefined;
  return named === undefined ? { agentId: defaultAgent(), harness: sessionId().harness } : { agentId: named };
}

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
    "usage: load-lock <command> [flags]        (--json works on read commands; <command> -h describes one)",
  ];
  const pad = Math.max(...COMMAND_GROUPS.flatMap((g) => g.items.map((c) => displayName(c).length)));
  for (const g of COMMAND_GROUPS) {
    lines.push("", `${g.title}:`);
    for (const c of g.items) lines.push(`  ${displayName(c).padEnd(pad)} ${describe(c)}`);
  }
  lines.push(
    "",
    "exit codes: 0 ok, 1 update available (update --check), 64 usage, 65 protocol error or a config file left as it is, 68 not granted yet, 69 offer/claim failed, 70 internal",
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
      const r = await withClient((c) => c.request("status", S("pool") ? { pool: S("pool") } : {}));
      out(r, () => {
        const lines: string[] = [];
        for (const p of (r as any).pools) {
          lines.push(
            `pool "${printable(p.pool)}": ${p.used}/${p.capacity} in use (held + outstanding offers)` +
              (p.queue.length ? `, ${p.queue.length} queued` : "") +
              (p.paused.length ? `, ${p.paused.length} paused` : ""),
          );
          for (const h of p.holders) {
            const phase = h.phase === "running_tracked" ? ` [tracked pid ${h.pid ?? "?"}${h.pgid ? "/pgid " + h.pgid : ""}]` : h.phase === "claimed" ? " [claimed, awaiting start]" : h.phase === "running_untracked" ? " [untracked, leased]" : "";
            lines.push(
              `  held: ${holderText(h)} (${Math.round((h.heldFor ?? 0) / 1000)}s)${phase}`,
            );
          }
          for (const o of p.offers) lines.push(`  offer: ${holderText(o)} (expires in ${Math.max(0, Math.round(((o.offerExpiresAt ?? 0) - Date.now()) / 1000))}s)`);
          p.queue.forEach((q: any, i: number) => {
            const tooHeavy = q.weight > Math.max(1, p.capacity) ? ` (weight ${q.weight}: not admitted before the capacity is raised)` : "";
            lines.push(`  queued #${i + 1}: ${holderText(q)}${tooHeavy}`);
          });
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
      // `dashboard` is the primary name; `top` stays as a hidden compat
      // alias. Falls back to a single rendered frame when stdout is not a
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
      if (B("remove") && (capacity !== undefined || B("create"))) fail("configure: --remove goes with neither --capacity nor --create");
      if (B("create") && !(S("pool") && capacity !== undefined)) fail("configure: --create needs the --pool to create and its --capacity");
      await withClient(async (c) => {
        let expected = N("expected-version") ?? -1;
        if (expected < 0) expected = ((await c.request("get_config", {})) as any).config.version;
        const changes: Record<string, unknown> = {};
        if (capacity !== undefined) changes.pools = { [S("pool", "heavy")]: { capacity, ...(B("create") ? { create: true } : {}) } };
        if (B("remove")) changes.pools = { [S("pool")]: { remove: true } };
        const settings = {
          offerTimeoutMs: N("offer-timeout-ms"),
          maxWaitMs: N("max-wait-ms"),
          maxTurnWaitMs: N("max-turn-wait-ms"),
          startTimeoutMs: N("start-timeout-ms"),
          untrackedLeaseMs: N("untracked-lease-ms"),
        };
        for (const [key, value] of Object.entries(settings)) if (value !== undefined) changes[key] = value;
        if (S("heavy-work-heuristic")) changes.guidance = { heavyWorkHeuristic: S("heavy-work-heuristic") };
        if (!Object.keys(changes).length) fail("configure: no changes given (--capacity, --remove, --offer-timeout-ms, --max-wait-ms, --max-turn-wait-ms, --start-timeout-ms, --untracked-lease-ms, --heavy-work-heuristic)");
        out(await c.request("configure", { expectedVersion: expected, changes, reason, author }));
      });
      return;
    }

    case "pending": {
      const r = await withClient((c) => c.request("pending", caller()));
      out(r);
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
        c.request(
          "acquire",
          acquireParams({
            agentLabel: S("label") || defaultLabel(),
            opKey: S("op-key") || fail("acquire: --op-key is required"),
            reason: S("reason") || fail("acquire: --reason is required"),
            waitMs: N("wait-ms") ?? 0,
          }),
        ),
      );
      out(r);
      if ((r as any).state !== "granted") process.exit(68);
      return;
    }

    case "claim": {
      const token = S("offer") || fail("claim: --offer <token> required");
      const r = await withClient((c) => c.request("claim", { offerToken: token, ...caller() }));
      out({ state: "granted", ...r });
      return;
    }

    case "release": {
      const token = S("permit") || fail("release: --permit <token> required");
      const r = await withClient((c) => c.request("release", { permitToken: token, outcome: S("outcome") || undefined, reason: S("reason") || undefined }));
      out({ ...r, note: releaseNote(r) });
      return;
    }

    case "cancel": {
      const id = S("id") || fail("cancel: --id <request-id> required");
      const r = await withClient((c) => c.request("cancel", { requestId: id, ...caller(), admin: B("admin") }));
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
      out(await withClient((c) => c.request("rejoin", { requestId: id, ...caller() })));
      return;
    }

    case "mark-started": {
      const token = S("permit") || fail("mark-started: --permit <token> required");
      out(await withClient((c) => c.request("mark_started", { permitToken: token })));
      return;
    }

    case "attach-pid": {
      const token = S("permit") || fail("attach-pid: --permit <token> required");
      const pid = N("pid") || fail("attach-pid: --pid required");
      out(await withClient((c) => attachPid(c, token, pid, [harnessGroup()])));
      return;
    }

    // Adapter heartbeat: renews the untracked-permit lease of this agent and
    // records liveness, exactly like the MCP server's and OpenCode plugin's
    // automatic heartbeats. Long-lived adapters (e.g. the Hermes plugin)
    // call this periodically so their sessions' mark_started permits
    // survive; a dead adapter lets the lease lapse and the daemon reclaims.
    case "heartbeat": {
      out(await withClient((c) => c.request("heartbeat", caller())));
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
          const r = await waitForTrackedJob({ client: c, requestId: job, timeoutMs });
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
        const r = await waitForTurn({ client: c, ...caller(), requestId: id, timeoutMs });
        // Hermes plugins up to 1.7.4 look for the advice in `detail`.
        out({ ...waitForTurnAnswer(r), detail: r.detail ?? r.nextAction });
        if (r.state === "granted" && r.entry?.permitToken) return;
        if (r.state === "still_queued") fail(`wait: still queued (position ${r.queuePosition ?? "?"}) after ${r.waitedMs}ms`, 68);
        fail(`wait: request is ${r.state.replace("_", " ")} — ${r.nextAction}`, 69);
      } finally {
        c.close();
      }
    }

    // ----------------------------------------------------------- run helper
    case "run": {
      if (rest.length === 0) fail("run: missing command: load-lock run [flags] -- <cmd>");
      if (args.values.permit === "") fail("run: --permit is empty");
      // Taken out before anything is started: neither the job nor an auto-spawned daemon inherits it.
      const envPermit = process.env.LOAD_LOCK_PERMIT;
      delete process.env.LOAD_LOCK_PERMIT;
      if (envPermit === "" && args.values.permit === undefined) fail("run: LOAD_LOCK_PERMIT is empty");
      await runWithPermit(rest, S("permit") || envPermit);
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
        const r = (await withClient((c) => c.request("hello", {}))) as any;
        out(r, () => {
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
      const report: Record<string, unknown> = {};
      report.node = process.version;
      report.platform = process.platform;
      const dir = stateDir();
      report.stateDir = dir;
      const sock = await answeringSocket();
      report.socket = sock;
      // Named pipes are kernel objects, not filesystem entries — probe by
      // connecting on Windows; on POSIX a file check is enough.
      report.socketExists = isWindows() ? await probeTransport(sock) : existsSync(sock);
      report.configExists = existsSync(join(dir, "config.json"));
      report.journalExists = existsSync(join(dir, "journal.json"));
      report.installedVersion = packageVersion();
      const warnings: string[] = [];
      const stateProblems: string[] = [];
      try {
        // One connection for all requests: if the handshake makes an
        // older daemon self-restart, they must finish before it
        // drains and exits.
        const { hello, insp, status } = await withClient(async (c) => ({
          hello: await c.request("hello", {}),
          insp: await c.request("inspect", {}),
          status: await c.request<StatusResult>("status", {}),
        }));
        stateProblems.push(...(status.warnings ?? []));
        report.hello = hello;
        report.effectiveCores = (insp as any).cpu.effectiveCores;
        report.pressure = (insp as any).pressure.note;
        report.procs = (insp as any).cpu.cgroupVersion;
        const dv = (hello as any).daemonVersion;
        let protocolVersion = (hello as any).protocolVersion;
        if (typeof dv === "string") {
          const installed = packageVersion();
          if (compareVersions(dv, installed) < 0) {
            warnings.push(
              `daemon v${dv} is older than this CLI v${installed}; ${skewHint((hello as any).sandbox)}`,
            );
            const up = (hello as any).sandbox ? undefined : await awaitDaemonUpgraded(sock, 5000, installed);
            if (up) {
              report.daemonUpgradedTo = up.daemonVersion;
              protocolVersion = up.protocolVersion;
              warnings.push(`daemon self-restarted to v${up.daemonVersion} (pid ${up.pid}) — now up to date`);
            } else if (up === null) {
              warnings.push(
                `daemon still runs v${dv}: neither its own copy nor the PATH install is v${installed} or newer — ` +
                  `run \`load-lock service restart\` from this copy (see docs/OPERATIONS.md "Update lifecycle")`,
              );
            }
          }
        } else {
          warnings.push(
            `pre-handshake daemon (no version in hello): restart it onto current code — \`load-lock service stop\`, then any load-lock command`,
          );
        }
        const protocol = protocolNote(protocolVersion);
        if (protocol) warnings.push(protocol);
      } catch (e) {
        report.daemon = `unreachable: ${(e as Error).message}`;
      }
      // Read last: the daemon started above may have set a damaged file aside.
      warnings.push(...new Set([...stateProblems, ...stateFileProblems(dir)]));
      // Multi-copy reality (issue #34): list every detectable copy and warn
      // when their versions drift apart.
      const copies = findInstalledCopies();
      report.copies = copies;
      // Runtime copies the daemon has seen via the handshake (issue #52),
      // and the copy the daemon itself runs from.
      const dinfo = readDaemonInfo(dir);
      if (dinfo?.packageRoot) report.daemonRuntime = { path: dinfo.packageRoot, version: dinfo.version ?? null };
      report.knownRuntimes = loadRuntimes(dir);
      if (dinfo?.sandboxSocket) report.sandboxSocket = dinfo.sandboxSocket;
      if (dinfo?.sandboxSocketError) warnings.push(`${dinfo.sandboxSocketError}; sandboxed clients cannot reach the daemon`);
      const versions = new Set(copies.map((c) => c.version).filter((v): v is string => v !== null));
      if (versions.size > 1) {
        warnings.push(
          `multiple load-lock versions installed (${[...versions].sort().join(", ")}): ` +
            copies.map((c) => `${c.source}=${c.version ?? "?"} (${c.path})`).join("; ") +
            ` — see docs/COMPATIBILITY.md "Multiple copies of load-lock" for which copy is authoritative for what`,
        );
      }
      // Claude Code wiring mode (#62): plugin, loose install, both or none.
      const ccMode = claudeCodeMode(inventoryHarness("claude-code", { project: process.cwd() }));
      report.claudeCodeMode = ccMode;
      if (ccMode === "both") {
        warnings.push(
          "Claude Code: the plugin and the loose `load-lock install` wiring are both active (harmless, but two MCP servers); " +
            "`load-lock install --harness claude-code` or `load-lock setup --yes` moves the loose entries out",
        );
      }
      // OpenCode plugin entries (#110): which copy / version each one loads.
      const ocPlugins = inventoryHarness("opencode", { project: process.cwd() }).integrations.filter((i) => i.kind === "plugin");
      report.opencodePlugins = ocPlugins.map((i) => ({ entry: i.detail, file: i.file, owner: i.owner, version: i.version ?? null, stale: i.stale ?? false }));
      const cliVersion = packageVersion();
      for (const i of ocPlugins) {
        if (i.stale && i.copy) {
          warnings.push(`OpenCode: plugins entry points at a missing copy ${i.copy}; re-run \`load-lock install --harness opencode\``);
        } else if (!i.legacy && i.version && i.version !== cliVersion) {
          warnings.push(
            `OpenCode: ${i.detail} loads load-lock v${i.version}, this CLI is v${cliVersion}; ` +
              "re-run `load-lock install --harness opencode` from the copy OpenCode should use",
          );
        }
      }
      report.warnings = warnings;
      out(report, () => JSON.stringify(report, null, 2));
      return;
    }

    case "recover": {
      const sub = rest[0] ?? "list";
      if (sub === "list" || sub === "orphans") {
        const r = await withClient((c) => c.request("admin_list", {}));
        out(r, () => {
          const hs = (r as any).holders as any[];
          if (!hs.length) return "load-lock: no held permits";
          return (
            "load-lock: held permits (recovery diagnostics)\n" +
            hs
              .map((h) => `  ${h.entry.requestId} [${h.entry.phase}] ${holderText(h.entry)}\n    ${h.diagnostics.note}`)
              .join("\n")
          );
        });
        return;
      }
      if (sub === "force-release") {
        const id = S("id") || fail("recover force-release: --id required");
        await withClient((c) => c.request("admin_release", { requestId: id }));
        process.stdout.write(`load-lock: force-released ${id}\n`);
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
          binDir: import.meta.dirname ? join(import.meta.dirname, "..") : undefined,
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
      const binDir = import.meta.dirname ? join(import.meta.dirname, "..") : undefined;
      const applied = await applyPlan(inv, plan, { project, binDir });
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

/** The command as the daemon stores it: a long one, such as a list of files, is cut and told apart by its digest. */
function describeCommand(command: string): string {
  if (command.length <= MAX_REASON) return command;
  const end = `… (sha256 ${createHash("sha256").update(command).digest("hex").slice(0, 12)})`;
  return command.slice(0, MAX_REASON - end.length) + end;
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
 */
async function runWithPermit(jobArgv: string[], givenPermit: string | undefined): Promise<void> {
  const described = describeCommand(jobArgv.join(" "));
  const client = new LLClient();
  let asked: AskedRequest | undefined;
  let pid: number | undefined;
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
      killProcessGroup(pid, signal);
      return;
    }
    stopping ??= giveBack().then((left) => {
      const code = 128 + constants.signals[signal];
      if (typeof left === "object") fail(notGranted(left), code);
      process.exit(code);
    });
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  try {
    await step(client.connect());
    let permitToken = givenPermit;
    if (!permitToken) {
      const request = acquireParams({
        agentLabel: S("label") || "load-lock run",
        opKey: S("op-key") || `run/${described}/${Date.now()}-${process.pid}`,
        reason: S("reason") || described,
        waitMs: B("no-queue") ? 0 : (N("wait-ms") ?? 5_000),
      });
      asked = { ...request, named: S("op-key") !== "", at: Date.now() };
      let acquired: AcquireResult;
      try {
        acquired = await step(client.request<AcquireResult>("acquire", request));
      } catch (err) {
        if (!(err instanceof ProtocolError && err.code === "unavailable")) throw err;
        const left = await giveBack();
        fail(typeof left === "object" ? `${err.message}\n${notGranted(left)}` : err.message, 70);
      }
      if (acquired.state === "denied") fail(`run: pool "${request.pool}" is busy and --no-queue was given; the command was not started`, 68);
      const { entry } = acquired;
      if (acquired.state !== "granted") {
        if (asked.named) fail(notGranted(entry), 68);
        const left = await step(giveBack());
        fail(
          left === "nothing left"
            ? `run: pool "${request.pool}" is busy; the command was not started and its request was cancelled. Give it an --op-key <key> to keep its place in the queue and be told how to wait for its turn`
            : `${notGranted(entry)}\n  or cancel it: load-lock cancel --id ${entry.requestId}${agentFlag(entry)}`,
          68,
        );
      }
      if (entry.phase !== "claimed") fail(alreadyRunning(entry), 69);
      permitToken = entry.permitToken!;
    }

    let job: PermitJob;
    try {
      // A single argument is a shell command line; several are an argv, executed as is so quoting survives.
      job = await step(
        startJobUnderPermit(client, permitToken, jobArgv.length === 1 ? jobArgv[0] : jobArgv, {
          cwd: resolve(S("cwd")),
          stdio: "inherit",
          onSpawn: (started) => {
            pid = started;
            if (stopping) killProcessGroup(started, "SIGKILL");
          },
        }),
      );
    } catch (err) {
      await giveBack();
      if (err instanceof JobStartError) fail(err.message, err.reason === "cannot_start" ? 65 : 69);
      throw err;
    }
    const code = await job.exitPromise;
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

/** A request of `run`: `named` by the user's `--op-key`, asked for `at` that time. */
interface AskedRequest {
  agentId: string;
  opKey: string;
  named: boolean;
  at: number;
}

/** What remains of a request given back: the one kept, or no answer from the daemon. */
type GivenBack = "nothing left" | "unknown" | OwnerEntrySnapshot;

/**
 * Cancels a request nobody else can name, and releases a permit granted since
 * the run asked, if nothing started under it.
 */
async function giveBackRequest(client: LLClient, { agentId, opKey, named, at }: AskedRequest): Promise<GivenBack> {
  // A request may turn into an offer or a permit between the look and the cancel.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { offers, queue, paused, held } = await client.request<PendingResult>("pending", { agentId });
      const entry = [...offers, ...queue, ...paused, ...held].find((e) => e.opKey === opKey || e.opKey === boundedOpKey(opKey));
      if (!entry) return "nothing left";
      if (entry.state !== "held") {
        if (named) return entry;
        await client.request("cancel", { requestId: entry.requestId, agentId });
      } else if (entry.phase === "claimed" && entry.since >= at) {
        await client.request("release", { permitToken: entry.permitToken, reason: "given back: no command started under it" });
      }
      return "nothing left";
    } catch {
      /* looked up again */
    }
  }
  return "unknown";
}

const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Names the owner of the request: a command run from another process may derive another id. */
const agentFlag = (entry: OwnerEntrySnapshot) => ` --agent ${quoted(entry.agentId)}`;

/** The `--cwd` given to this command, for the commands its output suggests. */
const cwdFlag = () => (S("cwd") ? ` --cwd ${quoted(resolve(S("cwd")))}` : "");

/** What to do about a request that waits for its turn, or missed it. */
function notGranted(entry: OwnerEntrySnapshot): string {
  const id = entry.requestId;
  const paused = entry.state === "paused";
  return [
    paused
      ? `request ${id} is paused: its offer expired or was declined; the command was not started. Put it back in the queue, then sleep until its turn:`
      : `queued at position ${entry.position ?? "?"} (request ${id}); the command was not started. Sleep until its turn, then run the command under the permit it prints:`,
    ...(paused ? [`  load-lock rejoin --id ${id}${agentFlag(entry)}`] : []),
    `  load-lock wait --id ${id}${agentFlag(entry)}`,
    `  load-lock run --permit <permit_token>${cwdFlag()} -- <cmd>`,
  ].join("\n");
}

/** The operation asked for already runs under the permit found for it. */
function alreadyRunning(entry: OwnerEntrySnapshot): string {
  const next =
    entry.phase === "running_tracked"
      ? `sleep until it finishes: load-lock wait --job ${entry.requestId}`
      : `release it once its work is done: load-lock pending${agentFlag(entry)} shows its permit token`;
  return `permit already in use: request ${entry.requestId} has the same --op-key and is ${entry.phase}; the command was not started; ${next}`;
}

main().catch((e) => {
  if (e instanceof ProtocolError) fail(e.message, e.code === "unavailable" ? 70 : 65);
  if (e instanceof UsageError) fail(e.message);
  if (e instanceof ConfigFileError) fail(e.message, 65);
  fail((e as Error)?.stack ?? String(e), 70);
});
