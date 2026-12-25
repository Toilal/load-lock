/** Where the output of a job goes: a file that outlives the process that started it, else pipes. */
import { type CleanupScope, type DaemonHandle, deadPids, isRunning, onCleanup, startDaemon, tempDir, until } from "./testutil.js";
import { connectMcp } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, closeSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LLClient } from "../shared/client.js";
import type { PermitJob } from "../shared/run-job.js";
import { jobStatusResult, startJobUnderPermit, stopJob } from "../shared/run-job.js";
import { TOOLS } from "../tools/table.js";

const posix = { skip: process.platform === "win32" ? "POSIX shell" : false };

const outputs = (d: DaemonHandle) => (existsSync(join(d.dir, "jobs")) ? readdirSync(join(d.dir, "jobs")) : []);

async function permitFor(c: LLClient, opKey: string): Promise<string> {
  const res = await c.request("acquire", { agentId: "agent", opKey, reason: "test" });
  assert.equal(res.state, "granted");
  return res.entry.permitToken;
}

async function start(t: CleanupScope, c: LLClient, command: string): Promise<PermitJob> {
  const job = await startJobUnderPermit(c, await permitFor(c, command), command);
  onCleanup(t, () => stopJob(job).catch(() => {}));
  return job;
}

async function ended(job: PermitJob): Promise<string> {
  await job.exitPromise;
  await job.releasePromise;
  return (await jobStatusResult(job)).output_tail as string;
}

/** An age at which a file of a killed process is removed. */
function age(path: string): void {
  const old = new Date(Date.now() - 25 * 3600_000);
  utimesSync(path, old, old);
}

const deaths: [string, (client: Awaited<ReturnType<typeof connectMcp>>, pid: number) => Promise<unknown>][] = [
  ["its MCP client closes", (client) => client.close()],
  ["its MCP server is killed", async (_client, pid) => process.kill(pid, "SIGKILL")],
];
for (const [death, end] of deaths) {
  test(`a job that keeps writing goes to its end when ${death}, and a later job removes its output (#115)`, posix, async (t) => {
    const d = await startDaemon(t);
    const c = d.client();
    const mcp = await connectMcp(t, d);
    const server = (mcp.transport as StdioClientTransport).pid!;
    const done = join(d.dir, "done");
    const permit_token = await permitFor(c, "job");
    await mcp.callTool({ name: "run_with_permit", arguments: { permit_token, command: `for i in $(seq 25); do echo $i || exit 1; sleep 0.2; done; touch '${done}'` } });
    await end(mcp, server);
    await until("the server is gone", () => !isRunning(server), 10_000, 20);
    assert.equal(existsSync(done), false, "the server is gone before the job ends");
    assert.equal((await c.request("status")).pools[0].holders.length, 1);

    await until("the job reaches its last command", () => existsSync(done), 15_000, 50);
    await until("the permit is released", async () => (await c.request("status")).pools[0].holders.length === 0, 5_000, 50);
    const [left] = outputs(d);
    assert.match(readFileSync(join(d.dir, "jobs", left), "utf8"), /^1\n2\n[^]*\n25\n$/);
    age(join(d.dir, "jobs", left));
    await ended(await start(t, c, "true"));
    assert.deepEqual(outputs(d), []);
  });
}

test("a job's output is a file for the user alone, removed once the job is over and still told (#115)", posix, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const job = await start(t, c, "echo out; echo err >&2; echo again; sleep 0.5; echo last; exit 3");
  await until("it writes", () => job.output!.tail().includes("again"), 5_000, 10);
  const [name] = outputs(d);
  assert.ok(name.startsWith(`job_${job.pid}_`), name);
  const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
  assert.deepEqual([mode(join(d.dir, "jobs")), mode(join(d.dir, "jobs", name))], ["700", "600"]);
  assert.equal(await ended(job), "out\nerr\nagain\nlast\n");
  assert.equal(job.exitCode, 3);
  assert.deepEqual(outputs(d), []);
});

test("the tail of a job's output is bounded and never holds part of a character (#115)", posix, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  for (const offset of [0, 1, 2]) {
    const file = join(d.dir, "text");
    writeFileSync(file, "€".repeat(20_000) + "x".repeat(offset));
    const tail = await ended(await start(t, c, `cat '${file}'`));
    assert.match(tail, /^€+x*$/);
    assert.ok(Buffer.byteLength(tail) > 16 * 1024 - 3 && Buffer.byteLength(tail) <= 16 * 1024, String(Buffer.byteLength(tail)));
  }
  const cut = await start(t, c, "printf 'a\\342\\202'; sleep 1; printf '\\254'");
  await until("it writes", () => cut.output!.tail() !== "", 5_000, 10);
  assert.equal(cut.output!.tail(), "a");
  assert.equal(await ended(cut), "a€");
});

for (const [holder, releaseFirst] of [["the daemon", false], ["nobody", true]] as const) {
  test(`the output of what a command left in the background is removed when it ends, its permit held by ${holder} (#115)`, posix, async (t) => {
    const d = await startDaemon(t);
    const c = d.client();
    const go = join(d.dir, "go");
    const job = await start(t, c, `(while [ ! -e '${go}' ]; do sleep 0.05; done; echo late) & echo early`);
    onCleanup(t, () => writeFileSync(go, ""));
    assert.equal(await ended(job), "early\n");
    assert.equal(job.heldByBackground, true);
    if (releaseFirst) {
      await c.request("release", { permitToken: job.permitToken });
      assert.equal((await jobStatusResult(job)).permit_released, true);
    }
    assert.equal(outputs(d).length, 1);
    writeFileSync(go, "");
    await until("the output is removed", () => outputs(d).length === 0, 15_000, 50);
    assert.equal(job.output!.tail(), "early\nlate\n");
  });
}

test("a server that exits leaves no output of a command that has exited, background processes or not (#115)", posix, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const mcp = await connectMcp(t, d);
  const done = join(d.dir, "done");
  const permit_token = await permitFor(c, "bg");
  await mcp.callTool({ name: "run_with_permit", arguments: { permit_token, command: `(sleep 1; echo x && touch '${done}') &`, wait: true } });
  assert.equal(outputs(d).length, 1);
  await mcp.close();
  assert.deepEqual(outputs(d), []);
  await until("the background process ends", () => existsSync(done), 5_000, 20);
});

test("the forms that agents are told to use for stderr keep what the job wrote before (#115)", posix, async (t) => {
  const d = await startDaemon(t);
  const job = await start(t, d.client(), "echo first; echo second >&2; echo third >> /dev/stderr; echo last");
  assert.equal(await ended(job), "first\nsecond\nthird\nlast\n");
  const { description } = TOOLS.find((tool) => tool.name === "run_with_permit")!;
  assert.match(description, /with >&2, since > \/dev\/stderr or > \/dev\/stdout empties that file/);
});

test("a command that does not start or loses its permit leaves no output (#115)", posix, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  await assert.rejects(startJobUnderPermit(c, await permitFor(c, "cwd"), "true", { cwd: join(d.dir, "missing") }), /cannot start command/);
  const permit = await permitFor(c, "lost");
  const racing = Object.create(c) as LLClient;
  racing.request = (async (method: string, params: Record<string, unknown>) => {
    if (method === "start_job") await c.request("release", { permitToken: permit });
    return c.request(method, params);
  }) as LLClient["request"];
  await assert.rejects(startJobUnderPermit(racing, permit, "sleep 30"), /was killed/);
  assert.deepEqual(outputs(d), []);
});

test("only the old output of a job that is over is removed (#115)", posix, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const { config } = await c.request("get_config");
  await c.request("configure", { expectedVersion: config.version, changes: { pools: { heavy: { capacity: 2 } } }, reason: "test", author: "test" });
  const running = await start(t, c, "sleep 30");
  const [live] = outputs(d);
  const scope = live.split("_")[2];
  const [dead] = await deadPids(1);
  const random = "0123456789ab";
  const old = [`job_${dead}_${scope}_${random}.log`];
  const kept = [
    live,
    `job_${dead}_${scope === "00000000" ? "11111111" : "00000000"}_${random}.log`,
    `job_${dead}_${scope}_${random}.log.txt`,
    `job_0_${scope}_${random}.log`,
    `starting_${random}.log`,
    "notes.log",
  ];
  const recent = `job_${dead}_${scope}_ba9876543210.log`;
  const dir = join(d.dir, "jobs");
  for (const name of [...old, ...kept.slice(1), recent]) writeFileSync(join(dir, name), "x");
  const directory = `job_${dead}_${scope}_aaaaaaaaaaaa.log`;
  mkdirSync(join(dir, directory));
  for (const name of [...old, ...kept, directory]) age(join(dir, name));

  await ended(await start(t, c, "true"));
  assert.deepEqual(outputs(d).sort(), [...kept, recent, directory].sort());
  assert.equal(running.exited, false);
});

const unusable: [string, (t: CleanupScope) => string][] = [
  ["there is no state dir", (t) => join(tempDir("ll-out-", t), "missing")],
  ["the state dir is empty, as a sandbox may see it", (t) => tempDir("ll-out-", t)],
  ["its directory is a file", (t) => {
    const dir = tempDir("ll-out-", t);
    writeFileSync(join(dir, "daemon.json"), "{}");
    writeFileSync(join(dir, "jobs"), "mine");
    return dir;
  }],
  ["its directory is a link", (t) => {
    const dir = tempDir("ll-out-", t);
    writeFileSync(join(dir, "daemon.json"), "{}");
    symlinkSync(tempDir("ll-elsewhere-", t), join(dir, "jobs"));
    return dir;
  }],
];
for (const [why, stateDir] of unusable) {
  test(`a job runs on pipes when ${why} (#115)`, posix, async (t) => {
    const d = await startDaemon(t);
    const dir = stateDir(t);
    const before = existsSync(dir) && readdirSync(dir);
    const c = new LLClient({ spawnDaemon: false, socket: d.sock, stateDir: dir });
    onCleanup(t, () => c.close());
    const job = await start(t, c, "echo piped; exit 4");
    assert.deepEqual(job.output!.stdio, ["ignore", "pipe", "pipe"]);
    await job.closed;
    assert.equal(await ended(job), "piped\n");
    assert.equal(job.exitCode, 4);
    assert.deepEqual(existsSync(dir) && readdirSync(dir), before);
  });
}

test("an output that cannot be closed or removed keeps no permit (#115)", { skip: posix.skip || (!process.getuid?.() && "root removes any file") }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const unclosed = await start(t, c, "sleep 0.3");
  closeSync((unclosed.output!.stdio as number[])[1]);
  await ended(unclosed);
  assert.equal(unclosed.permitReleased, true);
  assert.deepEqual(outputs(d), []);

  const unremoved = await start(t, c, "echo kept; sleep 0.3");
  onCleanup(t, () => chmodSync(join(d.dir, "jobs"), 0o700));
  chmodSync(join(d.dir, "jobs"), 0o500);
  assert.equal(await ended(unremoved), "kept\n");
  assert.equal(unremoved.permitReleased, true);
});
