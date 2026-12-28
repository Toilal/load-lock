/** `load-lock doctor`: the health report, and its summary for humans. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { stateFileProblems } from "../core/persist.js";
import { answeringSocket, withClient } from "../shared/client.js";
import type { HelloResult, InspectResult, StatusResult } from "../shared/protocol.js";
import { type RuntimeCopy, loadRuntimes, readDaemonInfo } from "../shared/runtimes.js";
import { isWindows, probeTransport, stateDir } from "../shared/transport.js";
import { compareVersions, packageVersion, protocolNote, skewHint } from "../shared/version.js";
import { type InstalledCopy, findInstalledCopies } from "./copies.js";
import { HARNESSES } from "./harnesses/types.js";
import { awaitDaemonUpgraded } from "./service.js";
import { type ClaudeCodeMode, type HookWiring, claudeCodeMode, hookWiring, inventoryHarness } from "./setup.js";

export interface DoctorReport {
  node: string;
  platform: string;
  stateDir: string;
  /** The daemon's log, which says why one did not start. */
  log: string;
  socket: string;
  socketExists: boolean;
  configExists: boolean;
  journalExists: boolean;
  installedVersion: string;
  /** Only when no daemon could be asked; `hello` is absent then. */
  daemon?: string;
  /** Whether no daemon ran before the report started one. */
  daemonStarted?: boolean;
  hello?: HelloResult;
  effectiveCores?: number;
  pressure?: string;
  /** The capacity of the default pool; absent, as `suggestedCapacity`, when the daemon suggests none or the mode of the pool is "auto". */
  capacity?: number;
  suggestedCapacity?: number;
  cgroupVersion?: string | null;
  daemonUpgradedTo?: string;
  copies: InstalledCopy[];
  daemonRuntime?: { path: string; version: string | null };
  knownRuntimes: RuntimeCopy[];
  sandboxSocket?: string;
  claudeCodeMode: ClaudeCodeMode;
  hooks: HookWiring[];
  opencodePlugins: { entry: string; file: string; owner: string; version: string | null; stale: boolean }[];
  /** The most urgent first. */
  warnings: string[];
}

/** How long the daemon has to say who it is, which it does at once unless it hangs. */
const HELLO_MS = 5_000;

export async function doctorReport(): Promise<DoctorReport> {
  const dir = stateDir();
  const installed = packageVersion();
  const wasRunning = await probeTransport(await answeringSocket());
  const warnings: string[] = [];
  const stateProblems: string[] = [];
  const asked: Partial<DoctorReport> = {};
  try {
    // One connection for all requests: if the handshake makes an
    // older daemon self-restart, they must finish before it
    // drains and exits.
    const { hello, insp, status } = await withClient(async (c) => ({
      hello: await c.request<HelloResult>("hello", {}, { timeoutMs: HELLO_MS }),
      insp: await c.request<InspectResult>("inspect", {}),
      status: await c.request<StatusResult>("status", {}),
    }));
    stateProblems.push(...(status.warnings ?? []));
    asked.daemonStarted = !wasRunning;
    asked.hello = hello;
    asked.effectiveCores = insp.cpu.effectiveCores;
    asked.pressure = insp.pressure.note;
    asked.cgroupVersion = insp.cpu.cgroupVersion;
    const { pools, suggestedCapacity } = insp.loadLock;
    if (suggestedCapacity !== undefined && pools.heavy && pools.heavy.mode !== "auto") Object.assign(asked, { capacity: pools.heavy.capacity, suggestedCapacity });
    warnings.push(...(await versionWarnings(hello, installed, asked)));
  } catch (e) {
    const { message } = e as Error;
    asked.daemon = `unreachable: ${message}`;
    warnings.push(`the daemon is unreachable: ${message}`);
  }
  const socket = await answeringSocket();
  // Read last: the daemon started above may have set a damaged file aside.
  warnings.push(...new Set([...stateProblems, ...stateFileProblems(dir)]));
  // Runtime copies the daemon has seen via the handshake (issue #52),
  // and the copy the daemon itself runs from.
  const dinfo = readDaemonInfo(dir);
  if (dinfo?.sandboxSocketError) warnings.push(`${dinfo.sandboxSocketError}; sandboxed clients cannot reach the daemon`);
  // Multi-copy reality (issue #34): list every detectable copy and warn
  // when their versions drift apart.
  const copies = findInstalledCopies();
  const versions = new Set(copies.map((c) => c.version).filter((v): v is string => v !== null));
  if (versions.size > 1) {
    warnings.push(
      `multiple load-lock versions installed (${[...versions].sort().join(", ")}): ` +
        copies.map((c) => `${c.source}=${c.version ?? "?"} (${c.path})`).join("; ") +
        ` — see docs/COMPATIBILITY.md "Multiple copies of load-lock" for which copy is authoritative for what`,
    );
  }

  const harnesses = HARNESSES.map((h) => inventoryHarness(h, { project: process.cwd() }));
  // Claude Code wiring mode (#62): plugin, loose install, both or none.
  const ccMode = claudeCodeMode(harnesses.find((h) => h.harness === "claude-code")!);
  if (ccMode === "both") {
    warnings.push(
      "Claude Code: the plugin and the loose `load-lock install` wiring are both active (harmless, but two MCP servers); " +
        "`load-lock install --harness claude-code` or `load-lock setup --yes` moves the loose entries out",
    );
  }
  const hooks = harnesses.map(hookWiring).filter((w): w is HookWiring => w !== undefined);
  for (const h of harnesses) {
    for (const u of h.unreadable) {
      if (!u.usable && (h.rung !== "none" || u.mentionsLoadLock)) warnings.push(`${h.harness}: ${u.file} ${u.reason}: load-lock can neither read nor edit it`);
    }
  }
  for (const w of hooks) {
    if (w.gone.length) warnings.push(`${w.harness}: hooks run a missing copy: ${w.gone.join(", ")}; \`load-lock setup\` says how to repair them`);
    if (w.state === "incomplete" && w.missing.length) warnings.push(`${w.harness}: hooks missing: ${w.missing.join(", ")}; \`load-lock setup\` says how to add them`);
  }
  // OpenCode plugin entries (#110): which copy / version each one loads.
  const ocPlugins = harnesses.find((h) => h.harness === "opencode")!.integrations.filter((i) => i.kind === "plugin");
  for (const i of ocPlugins) {
    if (i.stale && i.copy) {
      warnings.push(`OpenCode: plugins entry points at a missing copy ${i.copy}; re-run \`load-lock install --harness opencode\``);
    } else if (!i.legacy && i.version && i.version !== installed) {
      warnings.push(
        `OpenCode: ${i.detail} loads load-lock v${i.version}, this CLI is v${installed}; ` +
          "re-run `load-lock install --harness opencode` from the copy OpenCode should use",
      );
    }
  }

  return {
    node: process.version,
    platform: process.platform,
    stateDir: dir,
    log: join(dir, "daemon.log"),
    socket,
    // Named pipes are kernel objects, not filesystem entries — probe by
    // connecting on Windows; on POSIX a file check is enough.
    socketExists: isWindows() ? await probeTransport(socket) : existsSync(socket),
    configExists: existsSync(join(dir, "config.json")),
    journalExists: existsSync(join(dir, "journal.json")),
    installedVersion: installed,
    ...asked,
    copies,
    ...(dinfo?.packageRoot ? { daemonRuntime: { path: dinfo.packageRoot, version: dinfo.version ?? null } } : {}),
    knownRuntimes: loadRuntimes(dir),
    ...(dinfo?.sandboxSocket ? { sandboxSocket: dinfo.sandboxSocket } : {}),
    claudeCodeMode: ccMode,
    hooks,
    opencodePlugins: ocPlugins.map((i) => ({ entry: i.detail, file: i.file, owner: i.owner, version: i.version ?? null, stale: i.stale ?? false })),
    warnings,
  };
}

/** What the versions of the daemon and of this copy call for. Waits for an older daemon to restart. */
async function versionWarnings(hello: HelloResult, installed: string, report: Partial<DoctorReport>): Promise<string[]> {
  const warnings: string[] = [];
  const dv = hello.daemonVersion;
  let protocolVersion: number | undefined = hello.protocolVersion;
  if (typeof dv !== "string") {
    warnings.push("pre-handshake daemon (no version in hello): restart it onto current code — `load-lock service stop`, then any load-lock command");
  } else if (compareVersions(dv, installed) < 0) {
    warnings.push(`daemon v${dv} is older than this CLI v${installed}; ${skewHint(hello.sandbox)}`);
    const up = hello.sandbox ? undefined : await awaitDaemonUpgraded(await answeringSocket(), 5000, installed);
    if (up) {
      report.hello = { ...hello, ...up };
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
  const protocol = protocolNote(protocolVersion);
  return protocol ? [...warnings, protocol] : warnings;
}

const HOOK_STATE: Record<HookWiring["state"], string> = {
  plugin: "given by the plugin",
  wired: "wired",
  incomplete: "incomplete",
  unknown: "not known, a config cannot be read",
  none: "none (`load-lock setup` says how to add them)",
};

/** Human-readable report: the warnings first. */
export function formatDoctor(r: DoctorReport): string {
  const { hello } = r;
  const lines = r.warnings.length ? [`load-lock doctor: ${r.warnings.length} warning(s)`, ...r.warnings.map((w) => `  ! ${w}`)] : ["load-lock doctor: no problem found"];
  const rows: [string, string][] = [
    ["daemon", hello ? `pid ${hello.pid}, v${hello.daemonVersion ?? "?"}${r.daemonStarted ? ", started by this command" : ""}` : "unreachable"],
    ["socket", `${r.socket}${r.socketExists ? "" : " (missing)"}`],
    ["state dir", r.stateDir],
    ["log", r.log],
    ["this CLI", `v${r.installedVersion}, node ${r.node}, ${r.platform}`],
  ];
  if (hello) rows.push(["machine", `~${r.effectiveCores} effective core(s); ${r.pressure}`]);
  // A pool of capacity 0 is paused on purpose.
  if (r.capacity && r.capacity !== r.suggestedCapacity) {
    rows.push([
      "capacity",
      `heavy ${r.capacity}, ${r.suggestedCapacity} suggested for the cores and memory that the daemon may use, as a rule of thumb: ` +
        `\`load-lock configure --capacity ${r.suggestedCapacity} --reason "..."\` sets it`,
    ]);
  }
  for (const c of r.copies) rows.push(["copy", `${c.source} v${c.version ?? "?"} ${c.path}`]);
  for (const w of r.hooks) rows.push(["hooks", `${w.harness}: ${HOOK_STATE[w.state]}`]);
  for (const p of r.opencodePlugins) rows.push(["opencode", `${p.entry}${p.stale ? " (missing)" : ""}`]);
  const width = Math.max(...rows.map(([name]) => name.length));
  return [...lines, "", ...rows.map(([name, value]) => `${name.padEnd(width)}  ${value}`), "", "load-lock setup lists the integrations; doctor --json gives the whole report"].join("\n");
}
