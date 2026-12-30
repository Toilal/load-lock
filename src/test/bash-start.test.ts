/** Heavy work started with the Bash tool of Claude Code (#228): what the texts say, and the permit tied to the shell. */
import { type CleanupScope, type DaemonHandle, cliMainPath, delay, deadPids, isRunning, onCleanup, runNode, startDaemon, tempDir, trackChild, until } from "./testutil.js";
import { connectMcp } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { BASH_POLICY_BRIEF, POLICY_BRIEF, SETUP_HINT } from "../policy/text.js";
import { BASH_START, bashFindsCli, startsInBash } from "../shared/bash-start.js";
import { callingShell, type ProcReader, sharesPidsWith } from "../shared/identity.js";
import { releaseNote, START_WORK } from "../shared/next-action.js";
import type { EndCause, EntrySnapshot } from "../shared/protocol.js";
import { recogniseJob } from "../shared/recognise.js";
import type { LLClient } from "../shared/client.js";
import { waitForTrackedJob } from "../shared/wait-completion.js";
import { TOOLS } from "../tools/table.js";

const posix = { skip: process.platform === "win32" ? "POSIX shells" : false };
const SWEEPS_MS = 1_200;
const CLAUDE = { CLAUDE_CODE_SESSION_ID: "s1" };

/** A PATH with `node`, the shell's own programs and, unless told, the `load-lock` of this checkout. */
function pathWith(t: CleanupScope, cli = true): string {
  const bin = tempDir("ll-bin-", t);
  symlinkSync(process.execPath, join(bin, "node"));
  if (cli) {
    chmodSync(cliMainPath, 0o755);
    symlinkSync(cliMainPath, join(bin, "load-lock"));
  }
  return [bin, "/usr/bin", "/bin"].join(delimiter);
}

/** A PATH whose `load-lock` has this version. */
function pathOfVersion(t: CleanupScope, version: string, sub = "bin"): string {
  const root = tempDir("ll-copy-", t);
  const bin = join(root, sub);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version }));
  writeFileSync(join(bin, "load-lock"), "");
  return bin;
}

const hook = (d: { env: Record<string, string> }, PATH: string, [harness, event]: [string, string], input: object = {}) =>
  runNode([cliMainPath, "hook", harness, event], { env: { ...d.env, PATH }, input: JSON.stringify({ session_id: "s1", cwd: "/tmp", source: "startup", ...input }) });

async function permitOf(t: CleanupScope, d: DaemonHandle, agentId = "claude-code:s1") {
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.connect();
  const { entry } = await c.request("acquire", { agentId, opKey: "op", reason: "test", cwd: "/tmp" });
  return { c, requestId: entry.requestId as string, permit: entry.permitToken as string, held: async () => (await c.request("status")).pools[0].holders.length === 1 };
}

test("the Bash tool is recommended where it finds a load-lock that is not older", (t) => {
  const finds = (PATH: string, platform: NodeJS.Platform = "linux") => bashFindsCli({ PATH }, platform, "1.7.4");
  assert.equal(finds(pathOfVersion(t, "1.7.4")), true);
  assert.equal(finds(pathOfVersion(t, "1.8.0")), true);
  assert.equal(finds(pathOfVersion(t, "1.7.3")), false);
  assert.equal(finds([pathOfVersion(t, "1.7.3"), pathOfVersion(t, "1.8.0")].join(":")), false, "the first one runs");
  assert.equal(finds(tempDir("ll-none-", t)), false);
  assert.equal(finds(pathOfVersion(t, "1.8.0", "node_modules/.bin")), false, "npx puts it there for itself");
  assert.equal(finds(pathOfVersion(t, "1.8.0"), "win32"), false);
});

test("only a session of Claude Code starts in Bash", posix, (t) => {
  const PATH = pathWith(t);
  assert.equal(startsInBash({ ...CLAUDE, PATH }), true);
  assert.equal(startsInBash({ CLAUDE_CODE_SESSION_ID: " ", PATH }), false);
  assert.equal(startsInBash({ OPENCODE_SESSION_ID: "ses_1", PATH }), false);
  assert.equal(startsInBash({ PATH }), false);
});

test("the brief for Claude Code differs from the common one by how the work starts only", () => {
  const changed = (brief: string, other: string) => brief.split("\n").filter((line) => !other.split("\n").includes(line));
  const [line, ...more] = changed(BASH_POLICY_BRIEF, POLICY_BRIEF);
  assert.deepEqual(more, []);
  assert.ok(line.startsWith(`5. Start the work with the Bash tool`) && line.includes(`\`${BASH_START}\``), line);
  assert.match(line, /chain several commands with `&&`, as what follows a `;` would start without the permit too/);
  assert.match(line, /Use `run_with_permit` only for work that must outlive your session, or when `load-lock` cannot run there, never for a command that was refused\. A permit not started within the start deadline/);
  assert.ok(!POLICY_BRIEF.includes("Bash"));
  assert.ok(BASH_POLICY_BRIEF.length + SETUP_HINT.length < 8_000, "leaves room for the repository and the machine");
});

test("the start of a session, by harness and by the load-lock on the PATH", posix, async (t) => {
  const d = await startDaemon(t);
  const [withCli, without, older] = [pathWith(t), pathWith(t, false), pathOfVersion(t, "0.0.1")];
  for (const [harness, PATH, brief] of [
    ["claude-code", withCli, BASH_POLICY_BRIEF],
    ["claude-code", without, POLICY_BRIEF],
    ["claude-code", older, POLICY_BRIEF],
    ["codex", withCli, POLICY_BRIEF],
  ] as const) {
    const { stdout } = await hook(d, PATH, [harness, "session-start"], { session_id: `${harness}${PATH}` });
    assert.ok(stdout.startsWith(brief + "\n"), `${harness} ${PATH}: ${stdout}`);
  }
});

test("the MCP server says the same in its instructions and once a permit is there", posix, async (t) => {
  const d = await startDaemon(t);
  for (const [env, brief, start, not] of [
    [{ ...CLAUDE, PATH: pathWith(t) }, BASH_POLICY_BRIEF, BASH_START, START_WORK],
    [{ ...CLAUDE, PATH: pathWith(t, false) }, POLICY_BRIEF, START_WORK, BASH_START],
    [{ PATH: pathWith(t) }, POLICY_BRIEF, START_WORK, BASH_START],
  ] as const) {
    const mcp = await connectMcp(t, d, env);
    assert.ok(mcp.getInstructions()!.startsWith(brief + "\n"));
    const call = async (name: string, args: object) => JSON.parse(((await mcp.callTool({ name, arguments: { ...args } })) as any).content[0].text);
    const says = ({ next_action }: any, how: string) => assert.ok(next_action.includes(start) && !next_action.includes(not), `${how}: ${next_action}`);

    for (const { name, description } of (await mcp.listTools()).tools) {
      const common = TOOLS.find((tool) => tool.name === name)!.description;
      if (brief === POLICY_BRIEF || !/run_with_permit \(best|Prefer run_with_permit|you hold a permit for/.test(common)) assert.equal(description, common, name);
      else assert.ok(description!.includes(BASH_START) && !/run_with_permit \(best|Prefer run_with_permit/.test(description!), `${name}: ${description}`);
    }
    const first = await call("acquire", { op_key: "a", reason: "r" });
    says(first, "acquire");
    const early = await call("wait_for_completion", { request_id: first.entry.requestId, timeout_ms: 0 });
    assert.match(early.next_action, brief === POLICY_BRIEF ? /start the job first via run_with_permit/ : /with the Bash tool: load-lock attach-pid/);
    says(await call("wait_for_turn", { request_id: first.entry.requestId, timeout_ms: 0 }), "wait_for_turn, already held");
    const waiting = await call("acquire", { op_key: "b", reason: "r" });
    await call("release", { permit_token: first.entry.permitToken });
    const turn = await call("wait_for_turn", { request_id: waiting.entry.requestId, timeout_ms: 10_000 });
    says(turn, "wait_for_turn");
    const last = await call("acquire", { op_key: "c", reason: "r" });
    await call("release", { permit_token: turn.permit_token });
    let offer: any;
    await until("the offer", async () => (offer = (await call("pending", {})).offers[0]) !== undefined);
    says(await call("claim", { offer_token: offer.offerToken }), "claim");
    await call("release", { permit_token: (await call("pending", {})).held[0].permitToken });
    assert.equal(last.state, "queued");
  }
});

test("a permit taken back: the way to start next time", () => {
  const note = (endCause: EndCause, inBash?: boolean) => releaseNote({ releasedNow: false, entry: { endCause } as EntrySnapshot }, inBash);
  for (const cause of ["start_deadline", "lease_expired"] as const) {
    assert.ok(note(cause, true).endsWith(`Next time, start the work with the Bash tool as soon as you have the permit: ${BASH_START}.`), note(cause, true));
    assert.match(note(cause), /Next time, start the work via run_with_permit/);
  }
  assert.ok(!note("admin", true).includes("Next time"));
});

test("load-lock wait says the same in a session of Claude Code", posix, async (t) => {
  const d = await startDaemon(t);
  const { requestId } = await permitOf(t, d);
  const wait = async (env: Record<string, string>, by = "--id") =>
    JSON.parse((await runNode([cliMainPath, "wait", by, requestId, "--agent", "claude-code:s1", "--timeout", "0"], { env: { ...d.env, PATH: pathWith(t), ...env } })).stdout).next_action;
  assert.ok((await wait(CLAUDE)).includes(BASH_START));
  assert.ok((await wait({})).includes(START_WORK));
  const ofJob = await wait(CLAUDE, "--job");
  assert.ok(ofJob.includes(BASH_START) && !ofJob.includes("run_with_permit"), ofJob);
  assert.match(await wait({}, "--job"), /start the job first via run_with_permit/);
  const daemon174 = { state: "job_unknown", nextAction: "start the job (run_with_permit / attach_pid / start_job) first", detail: 'held permit in phase "claimed"' };
  const client = { request: async (method: string) => (method === "wait_for_completion" ? daemon174 : {}) } as unknown as LLClient;
  assert.ok((await waitForTrackedJob({ client, requestId: "r", timeoutMs: 0, inBash: true })).nextAction!.includes(BASH_START));

  const run = async (env: Record<string, string>) =>
    (await runNode([cliMainPath, "run", "--op-key", "other", "--wait-ms", "0", "--cwd", "/tmp", "--", "true"], { env: { ...d.env, PATH: pathWith(t), ...env } })).stderr;
  const refused = await run(CLAUDE);
  assert.ok(refused.includes("with the Bash tool: load-lock attach-pid --permit <permit_token> && cd '/tmp' && <cmd>") && !refused.includes("load-lock run"), refused);
  assert.ok((await run({})).includes("  load-lock run --permit <permit_token> --cwd '/tmp' -- <cmd>"));
});

test("a heavy command refused, and an offer told to an idle session, say how to start", posix, async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-repo-", t);
  mkdirSync(join(cwd, ".git"));
  writeFileSync(join(cwd, ".load-lock.json"), JSON.stringify({ heavyCommands: [{ command: "npm test" }] }));
  const [withCli, without] = [pathWith(t), pathWith(t, false)];
  const input = { cwd, tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "toolu_1" };
  const reason = async (harness: string, PATH: string) => JSON.parse((await hook(d, PATH, [harness, "check-command"], input)).stdout).hookSpecificOutput.permissionDecisionReason;
  assert.ok((await reason("claude-code", withCli)).includes(`start the command with the Bash tool: ${BASH_START}.`));
  const inBash = await reason("claude-code", withCli);
  assert.ok(inBash.endsWith("Without these tools: load-lock acquire --reason <why> --op-key <key> --weight <declared weight>, then the same command."), inBash);
  assert.ok(!inBash.includes("load-lock run"), "a rule that denies the command would not apply");
  for (const [harness, PATH] of [["claude-code", without], ["codex", withCli]]) assert.match(await reason(harness, PATH), /start the command with run_with_permit\./);

  const { c, permit } = await permitOf(t, d, "other");
  await c.request("acquire", { agentId: "claude-code:s1", opKey: "waits", reason: "r", cwd });
  await c.request("release", { permitToken: permit });
  const told = JSON.parse((await hook(d, withCli, ["claude-code", "stop"], { cwd })).stdout).reason;
  assert.ok(told.includes(`with the Bash tool: ${BASH_START}`), told);

  const { offers } = await c.request("pending", { agentId: "claude-code:s1" });
  await c.request("claim", { offerToken: offers[0].offerToken, agentId: "claude-code:s1" });
  const command = `load-lock attach-pid --permit prm_x && npm test`;
  const { code, stdout } = await hook(d, withCli, ["claude-code", "check-command"], { ...input, tool_input: { command } });
  assert.deepEqual([code, stdout], [0, ""], "it starts with the permit of the session");
});

/** Runs `script` as the Bash tool does: a shell that leads its own group and is not a prompt. */
function bash(t: CleanupScope, d: DaemonHandle, script: string, PATH = pathWith(t)): ChildProcess {
  return trackChild(spawn("bash", ["-c", script], { env: { ...d.env, PATH }, stdio: ["ignore", "pipe", "pipe"], detached: true }), t);
}

test("a permit tied to the shell is held until its work has ended, background processes included", posix, async (t) => {
  const d = await startDaemon(t);
  const dir = tempDir("ll-work-", t);
  const { c, permit, held } = await permitOf(t, d);
  const shell = bash(t, d, `load-lock attach-pid --permit ${permit} && { sleep 60 >/dev/null 2>&1 & echo $! > '${dir}/child'; echo $$ > '${dir}/shell'; }`);
  let out = "";
  shell.stdout!.on("data", (s) => (out += s));
  await once(shell, "close");
  const child = Number(readFileSync(join(dir, "child"), "utf8"));
  onCleanup(t, () => {
    if (isRunning(child)) process.kill(child, "SIGKILL");
  });
  assert.equal(JSON.parse(out).tracks, "process_group", out);
  const [holder] = (await c.request("status")).pools[0].holders;
  assert.equal(holder.pid, Number(readFileSync(join(dir, "shell"), "utf8")), "the shell, not load-lock");
  assert.match(readFileSync(join(d.dir, "journal.json"), "utf8"), /"mayLower": *true/, "it does not hold the agent");
  await delay(SWEEPS_MS);
  assert.equal(await held(), true);
  process.kill(child, "SIGKILL");
  await until("the release", async () => !(await held()));
});

test("work stopped after mark-stopping is not learnt", posix, async (t) => {
  const d = await startDaemon(t);
  const { c } = await permitOf(t, d, "other");
  await c.request("release", { permitToken: (await c.request("pending", { agentId: "other" })).held[0].permitToken! });
  const job = recogniseJob("make build", "/tmp");
  for (const [how, notLearnt] of [["true", "ended_early"], ["load-lock mark-stopping --permit $PERMIT; sleep 60", "stopped"]] as const) {
    const { entry } = await c.request("acquire", { agentId: "a", opKey: how, reason: "r", job });
    const shell = bash(t, d, `load-lock attach-pid --permit ${entry.permitToken} && ${how.replace("$PERMIT", entry.permitToken!)}; echo end`);
    if (notLearnt === "stopped") {
      let out = "";
      shell.stdout!.on("data", (s) => (out += s));
      await until("mark-stopping", () => (out.match(/^}/gm) ?? []).length === 2);
      process.kill(-shell.pid!, "SIGKILL");
    }
    await until("the end", async () => (await c.request("explain_job", { job })).history[0]?.notLearnt === notLearnt);
  }
});

test("without its permit, the command does not start", posix, async (t) => {
  const d = await startDaemon(t);
  const { c, permit } = await permitOf(t, d);
  await c.request("release", { permitToken: permit });
  const ran = join(tempDir("ll-work-", t), "ran");
  for (const token of [permit, "prm_unknown"]) {
    const [code] = await once(bash(t, d, `load-lock attach-pid --permit ${token} && touch '${ran}'`), "close");
    assert.notEqual(code, 0);
    assert.equal(existsSync(ran), false, token);
  }
});

test("a shell that stays open, or none, is not tied to a permit", posix, async (t) => {
  const d = await startDaemon(t);
  const { c, permit } = await permitOf(t, d);
  const said = async (child: ChildProcess) => {
    let err = "";
    child.stderr!.on("data", (s) => (err += s));
    const [code] = await once(child, "close");
    assert.equal(code, 64, err);
    return err;
  };
  assert.match(await said(bash(t, d, `set -m; load-lock attach-pid --permit ${permit}; exit $?`)), /this shell stays open after the work.*load-lock run --permit/);
  const direct = spawn(process.execPath, [cliMainPath, "attach-pid", "--permit", permit], { env: d.env, stdio: ["ignore", "pipe", "pipe"] });
  assert.match(await said(trackChild(direct, t)), /the shell that runs this command cannot be told; give the process with --pid/);
  const zero = await runNode([cliMainPath, "attach-pid", "--permit", permit, "--pid", "0"], { env: d.env });
  assert.deepEqual([zero.code, zero.stdout], [64, ""]);
  assert.match(zero.stderr, /--pid must be the id of a process/);
  assert.equal((await c.request("status")).pools[0].holders[0].phase, "claimed", "the permit is still there to use");
});

test("a shell whose processes the daemon does not see is not tied to a permit", posix, async (t) => {
  const reader: ProcReader = { stat: () => null, argv: (pid) => (pid === 7 ? ["/usr/bin/node", "/opt/load-lock/dist/core/daemon-main.js"] : pid === 8 ? ["bash"] : []) };
  assert.equal(sharesPidsWith(7, reader), true);
  assert.equal(sharesPidsWith(8, reader), false, "another process has its pid here");
  assert.equal(sharesPidsWith(9, reader), false, "no process has it");
  assert.equal(sharesPidsWith(7, reader, 41_000), false, "the /proc of the machine, seen from a sandbox");
  assert.equal(sharesPidsWith(7, null), false);

  const dir = tempDir("ll-ns-", t);
  const script = join(dir, "attach.mjs");
  const attach = join(dirname(dirname(cliMainPath)), "shared", "attach-pid.js");
  writeFileSync(
    script,
    `import { attachCallingShell } from ${JSON.stringify(attach)};
const asked = [];
const client = { request: async (method) => (asked.push(method), { pid: process.pid }) };
await attachCallingShell(client, "prm_x").catch((err) => console.log(err.message));
console.log(asked.join());`,
  );
  const shell = trackChild(spawn("bash", ["-c", `'${process.execPath}' '${script}'; exit`], { stdio: ["ignore", "pipe", "inherit"], detached: true }), t);
  let out = "";
  shell.stdout!.on("data", (s) => (out += s));
  await once(shell, "close");
  assert.match(out, /^the daemon does not see the processes of this shell.*run_with_permit.*mark-started/);
  assert.equal(out.trim().split("\n")[1], "hello", "nothing is tied");
});

test("the calling shell is found past what launches load-lock", async () => {
  const table: Record<number, [ppid: number, comm: string, ...argv: string[]]> = {
    10: [1, "claude", "claude"],
    11: [10, "bash", "/bin/bash", "-c", "npx load-lock"],
    12: [11, "timeout", "timeout", "9"],
    13: [12, "node", "npm exec @aron98/load-lock attach-pid"],
    14: [13, "sh", "/bin/sh", "/opt/bin/load-lock"],
    15: [10, "python3", "python3", "x.py"],
  };
  const reader: ProcReader = {
    stat: (pid) => (table[pid] ? { pid, ppid: table[pid][0], comm: table[pid][1], startTime: "1" } : null),
    argv: (pid) => table[pid]?.slice(2) as string[],
  };
  for (const from of [11, 12, 13, 14]) assert.equal(callingShell(from, reader), 11, String(from));
  for (const from of [10, 15, 99, 1]) assert.equal(callingShell(from, reader), undefined, String(from));
  assert.equal(callingShell(11, null), undefined, "Windows");
  const [gone] = await deadPids(1);
  assert.equal(callingShell(gone), undefined);
});
