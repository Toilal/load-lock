/**
 * What a permit attached to a running process waits for, on the MCP server,
 * the OpenCode plugin and the CLI, against a real daemon and real processes.
 */
import { type CleanupScope, type DaemonHandle, deadPids, delay, isRunning, mcpMainPath, onCleanup, runCli, spawnSleep, startDaemon, tempDir, trackChild, until } from "./testutil.js";
import { connectMcp, openCodeTools } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { attachPid } from "../shared/attach-pid.js";
import type { LLClient } from "../shared/client.js";
import { harnessGroup, processGroup } from "../shared/identity.js";

const posix = { skip: process.platform === "win32" ? "POSIX process groups" : false };
/** Several sweeps of a test daemon (250 ms each). */
const SWEEPS_MS = 1_200;

type Attach = (permitToken: string, pid: number) => Promise<any>;

async function overMcp(t: CleanupScope, d: DaemonHandle, args?: string[]): Promise<Attach> {
  const c = await connectMcp(t, d, {}, args);
  return async (permit_token, pid) => {
    const res = await c.callTool({ name: "attach_pid", arguments: { permit_token, pid } });
    return JSON.parse((res.content as any)[0].text);
  };
}

const OWN_GROUP = "require('node:child_process').spawn(process.execPath, [process.argv[1]], { stdio: 'inherit', detached: true })";

const surfaces: Record<string, (t: CleanupScope, d: DaemonHandle) => Promise<Attach>> = {
  mcp: overMcp,
  "mcp in a group of its own": (t, d) => overMcp(t, d, ["-e", OWN_GROUP, mcpMainPath]),
  opencode: async (t, d) => {
    const call = await openCodeTools(t, d);
    return (permit_token, pid) => call("attach_pid", { permit_token, pid });
  },
  cli: async (_t, d) => async (permit, pid) => {
    const res = await runCli(d, ["attach-pid", "--permit", permit, "--pid", String(pid)]);
    assert.equal(res.code, 0, res.stderr);
    return JSON.parse(res.stdout);
  },
};

async function heldPermit(t: CleanupScope, d: DaemonHandle): Promise<{ c: LLClient; permit: string; held: () => Promise<boolean> }> {
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.connect();
  const res = await c.request("acquire", { agentId: "agent", opKey: "op", reason: "test" });
  assert.equal(res.state, "granted");
  return { c, permit: res.entry.permitToken, held: async () => (await c.request("status")).pools[0].holders.length === 1 };
}

/** A shell leading its group, with a background child; it exits when its stdin ends. */
async function shellWithChild(t: CleanupScope, script = "sleep 60 >/dev/null 2>&1 & echo $!; read line"): Promise<{ shell: ChildProcess; child: number }> {
  const shell = trackChild(spawn("sh", ["-c", script], { stdio: ["pipe", "pipe", "ignore"], detached: true }), t);
  const child = Number(String((await once(shell.stdout!, "data"))[0]));
  onCleanup(t, () => {
    if (isRunning(child)) process.kill(child, "SIGKILL");
  });
  return { shell, child };
}

async function endShell(shell: ChildProcess): Promise<void> {
  const exited = once(shell, "exit");
  shell.stdin!.end();
  await exited;
}

for (const [name, connect] of Object.entries(surfaces)) {
  test(`attach_pid (${name}): the permit is held until the background child of the attached shell exits`, posix, async (t) => {
    const d = await startDaemon(t);
    const attach = await connect(t, d);
    const { permit, held } = await heldPermit(t, d);
    const { shell, child } = await shellWithChild(t);

    const res = await attach(permit, shell.pid!);
    assert.equal(res.tracks, "process_group");
    assert.equal(res.entry.pgid, shell.pid);
    await endShell(shell);
    await delay(SWEEPS_MS);
    assert.equal(await held(), true, "held while the child runs");

    process.kill(child, "SIGKILL");
    await until("the sweep releases the permit", async () => !(await held()));
  });

  test(`attach_pid (${name}): a pid in the group of the harness is tracked alone`, posix, async (t) => {
    const d = await startDaemon(t);
    const attach = await connect(t, d);
    const { permit, held } = await heldPermit(t, d);
    const job = spawnSleep(60, t);
    assert.equal(processGroup(job.pid!), processGroup(process.pid));

    const res = await attach(permit, job.pid!);
    assert.equal(res.tracks, "pid");
    assert.match(res.note, /harness/);
    assert.equal(res.entry.pgid, undefined);
    job.kill("SIGKILL");
    await until("the sweep releases the permit", async () => !(await held()));
  });
}

test("attach_pid: a caller that names no group to ignore gets the pid alone", posix, async (t) => {
  const d = await startDaemon(t);
  const { c, permit, held } = await heldPermit(t, d);
  const { shell } = await shellWithChild(t);
  const res = await attachPid(c, permit, shell.pid!, [1, undefined]);
  assert.equal(res.tracks, "pid");
  assert.match(res.note!, /did not say/);
  await endShell(shell);
  await until("the sweep releases the permit", async () => !(await held()));
});

test("attach_pid: a shell that has already exited holds the permit until its background child exits", posix, async (t) => {
  const d = await startDaemon(t);
  const { c, permit, held } = await heldPermit(t, d);
  const { shell, child } = await shellWithChild(t);
  await endShell(shell);
  const res = await attachPid(c, permit, shell.pid!, []);
  assert.equal(res.tracks, "process_group");
  await delay(SWEEPS_MS);
  assert.equal(await held(), true, "held while the child runs");
  process.kill(child, "SIGKILL");
  await until("the sweep releases the permit", async () => !(await held()));
});

const NESTED = "sh -c 'sleep 60 >/dev/null 2>&1 & echo $!; wait' &";
const launchers: [string, string, "pid" | "process_group"][] = [
  ["the shell that started it leads the group", "sleep 60 >/dev/null 2>&1 & echo $!; read line", "pid"],
  ["a shell leads the group of an orphan", "(sleep 60 >/dev/null 2>&1 & echo $!); read line", "pid"],
  ["the shell that started it is in the group, whose leader has exited", NESTED, "pid"],
  ["what started it has exited", "(sleep 60 >/dev/null 2>&1 & echo $!)", "process_group"],
];
for (const [name, script, tracks] of launchers) {
  test(`attach_pid: a job is not tied to a group that holds what started it: ${name}`, posix, async (t) => {
    const d = await startDaemon(t);
    const { c, permit, held } = await heldPermit(t, d);
    const { shell, child } = await shellWithChild(t, script);
    if (!script.endsWith("read line")) await until("the leader has exited", () => shell.exitCode !== null, 5_000, 20);
    const res = await attachPid(c, permit, child, []);
    assert.equal(res.tracks, tracks);
    process.kill(child, "SIGKILL");
    await until("the sweep releases the permit", async () => !(await held()));
    if (script.endsWith("read line")) assert.equal(shell.exitCode, null, "the shell still runs");
  });
}

test("attach_pid (mcp): the pid alone when the walk to the harness gives up", posix, async (t) => {
  const d = await startDaemon(t);
  const script = join(tempDir("ll-deep-", t), "deep.sh");
  writeFileSync(script, 'n=$1; shift\nif [ "$n" -gt 0 ]; then sh "$0" $((n - 1)) "$@"; else "$@"; fi\n:\n');
  const deep = "require('node:child_process').spawn('sh', [process.argv[1], '33', process.execPath, process.argv[2]], { stdio: 'inherit' })";
  const attach = await overMcp(t, d, ["-e", deep, script, mcpMainPath]);
  const { permit } = await heldPermit(t, d);
  const { shell } = await shellWithChild(t);
  const res = await attach(permit, shell.pid!);
  assert.equal(res.tracks, "pid");
  assert.match(res.note, /did not say/);
});

test("attach_pid: a missing process, and a malformed list of groups", posix, async (t) => {
  const d = await startDaemon(t);
  const { c, permit } = await heldPermit(t, d);
  const [pid] = await deadPids(1);
  await assert.rejects(c.request("attach_pid", { permitToken: permit, pid, ignorePgids: [0] }), /ignorePgids must be a list of positive integers/);
  const res = await attachPid(c, permit, pid, []);
  assert.equal(res.tracks, "pid");
  assert.match(res.note!, /no process group is found/);
});

test("attach_pid: an older daemon is reported as tracking the pid alone", async () => {
  const older = { request: async () => ({ entry: {} }) } as unknown as LLClient;
  const res = await attachPid(older, "permit", 1234, [1]);
  assert.equal(res.tracks, "pid");
  assert.match(res.note!, /older version/);
});

test("harnessGroup: the group of init when the walk ends there, as in a container whose harness is pid 1", posix, async () => {
  const [gone] = await deadPids(1);
  assert.equal(harnessGroup(1), processGroup(1));
  assert.equal(harnessGroup(process.pid), processGroup(process.pid));
  assert.equal(harnessGroup(gone), undefined);
});

test("processGroup: read from the ps table on macOS, unknown on Windows", () => {
  const ps = () => "  4242   4200 Fri Nov 27 17:15:58 2026    \n";
  assert.equal(processGroup(4242, "darwin", ps), 4200);
  assert.equal(processGroup(4243, "darwin", ps), undefined);
  assert.equal(processGroup(4242, "darwin", () => null), undefined);
  assert.equal(processGroup(process.pid, "win32"), undefined);
});
