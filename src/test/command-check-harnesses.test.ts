/** The check of heavy commands without a permit, as Codex, OpenCode and Hermes run it (#225). */
import { type CleanupScope, cliMainPath, daemonEnv, type DaemonHandle, onCleanup, probe, runCli, runNode, spawnSleep, startDaemon, tempDir } from "./testutil.js";
import { hermesTools, noPython } from "./hermes-tools.js";
import { openCodeTools } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";

interface Answer {
  started: boolean;
  told: string;
}
type Shell = (command: string, more?: { id?: string; workdir?: string }) => Promise<Answer>;
type Daemon = Pick<DaemonHandle, "dir" | "sock" | "env">;

interface Harness {
  name: string;
  /** The agent that the session acquires as. */
  agent: string;
  skip?: string | false;
  open: (t: CleanupScope, d: Daemon, dir: string) => Promise<Shell>;
}

const HARNESSES: Harness[] = [
  {
    name: "codex",
    agent: "codex-1",
    open: async (_t, d, dir) => async (command, { id = "call_1", workdir = "." } = {}) => {
      const input = { session_id: "s1", turn_id: "t1", cwd: resolve(dir, workdir), hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: id };
      const { code, stdout, stderr } = await runNode([cliMainPath, "hook", "codex", "check-command"], { env: { ...d.env, LOAD_LOCK_AGENT: "codex-1" }, input: JSON.stringify(input) });
      assert.deepEqual([code, stderr], [0, ""]);
      if (!stdout) return { started: true, told: "" };
      const { hookEventName, permissionDecision, permissionDecisionReason, additionalContext } = JSON.parse(stdout).hookSpecificOutput;
      assert.equal(hookEventName, "PreToolUse");
      return { started: permissionDecision !== "deny", told: permissionDecisionReason ?? additionalContext };
    },
  },
  { name: "opencode", agent: "ses_1", open: async (t, d, dir) => (await openCodeTools(t, d, "1", dir)).shell },
  {
    name: "hermes",
    agent: "hermes:s1",
    skip: noPython,
    open: async (t, d, dir) => {
      const call = hermesTools(d, t);
      await call("work_in", { cwd: dir });
      return async (command, { id = "call_1", workdir } = {}) => {
        const { action, ...answer } = await call("terminal", { id, args: { command, ...(workdir !== undefined && { workdir }) } });
        assert.equal(action, answer.started ? undefined : "block");
        return answer;
      };
    },
  },
];

const inEach = (name: string, run: (t: CleanupScope, harness: Harness) => Promise<void>) => {
  for (const harness of HARNESSES) test(`${harness.name}: ${name}`, { skip: harness.skip || false }, (t) => run(t, harness));
};

/** A git repository that declares `npm test`, and in its directory `other`, a repository that declares `make`. */
function repository(t: CleanupScope): string {
  const dir = realpathSync(tempDir("ll-check-", t));
  mkdirSync(join(dir, ".git"));
  mkdirSync(join(dir, "other", ".git"), { recursive: true });
  writeFileSync(join(dir, ".load-lock.json"), JSON.stringify({ heavyCommands: [{ command: "npm test", weight: 2, opKey: "tests" }] }));
  writeFileSync(join(dir, "other", ".load-lock.json"), JSON.stringify({ heavyCommands: [{ command: "make" }] }));
  return dir;
}

const STARTS = { started: true, told: "" };

inEach("a declared command without a permit does not start, a light one does, each judged where it runs", async (t, { agent, open }) => {
  const d = await startDaemon(t);
  const dir = repository(t);
  const shell = await open(t, d, dir);
  const { started, told } = await shell("git status; npm test 2>&1 | tail");
  assert.equal(started, false);
  assert.match(told, /was not started/);
  assert.ok(told.includes(`{"command":"npm test","weight":2,"op_key":"tests"}, run in ${JSON.stringify(dir)}`), told);
  assert.match(told, /acquire tool with a short reason.*run_with_permit/);
  assert.equal(JSON.parse((await runCli(d, ["pending", "--agent", agent])).stdout).queue.length, 0, "nothing is asked for in its name");

  for (const line of ["ls", "make", "npm test one.test.js", "for i in 1 2; do npm test; done", "load-lock run --reason r -- npm test", ""]) assert.deepEqual(await shell(line), STARTS, line);
  assert.deepEqual(await shell("npm test", { workdir: join(dir, "other") }), STARTS);
  assert.match((await shell("make", { workdir: "other" })).told, /"command":"make"/);
});

inEach("a permit of the session that nothing runs under yet lets the command start", async (t, { agent, open }) => {
  const d = await startDaemon(t);
  const shell = await open(t, d, repository(t));
  const c = d.client();
  const acquire = async (agentId: string) => {
    await c.request("acquire", { agentId, opKey: "k", reason: "r" });
    return (await c.request("pending", { agentId })).held[0].permitToken!;
  };
  const other = await acquire("another");
  assert.equal((await shell("npm test")).started, false);
  await c.request("release", { permitToken: other });

  const permitToken = await acquire(agent);
  assert.deepEqual(await shell("npm test"), STARTS);
  await c.request("mark_started", { permitToken });
  assert.deepEqual(await shell("npm test"), STARTS);
  await c.request("release", { permitToken });

  await c.request("attach_pid", { permitToken: await acquire(agent), pid: spawnSleep(60, t, true).pid! });
  assert.equal((await shell("npm test")).started, false, "the permit is that of another job");
});

inEach("the setting reminds with the result, once a command, or turns the check off", async (t, { open }) => {
  const d = await startDaemon(t);
  const shell = await open(t, d, repository(t));
  const set = async (value: string) => assert.equal((await runCli(d, ["configure", "--heavy-commands", value, "--reason", "r"])).code, 0);
  await set("remind");
  const { started, told } = await shell("npm test");
  assert.equal(started, true);
  assert.match(told, /started heavy work without a permit:\n- declared .*\nNext time, get a permit first/);
  assert.deepEqual(await shell("ls", { id: "call_2" }), STARTS);
  assert.match((await shell("npm test", { id: "call_3" })).told, /without a permit/);
  assert.match((await shell("npm test", { id: "call_5" })).told, /without a permit/);
  await set("off");
  assert.deepEqual(await shell("npm test", { id: "call_4" }), STARTS);
});

inEach("without a daemon, or with one that does not answer in time, the command starts and no daemon is started", async (t, { open }) => {
  const dir = tempDir("ll-check-down-", t);
  const env = daemonEnv(dir);
  const sock = env.LOAD_LOCK_SOCKET;
  const shell = await open(t, { dir, sock, env: { ...env, LOAD_LOCK_NO_SPAWN: "0" } }, repository(t));
  assert.deepEqual(await shell("npm test"), STARTS);
  assert.equal(await probe(sock), false);

  const sockets: Socket[] = [];
  const silent = createServer((socket) => void sockets.push(socket));
  await new Promise<void>((listening) => silent.listen(sock, listening));
  onCleanup(t, () => (sockets.forEach((socket) => socket.destroy()), silent.close()));
  const start = Date.now();
  assert.deepEqual(await shell("npm test"), STARTS);
  assert.ok(sockets.length > 0, "the daemon was asked");
  assert.ok(Date.now() - start < 5_000, `${Date.now() - start} ms`);
});

for (const [name, agent] of [["codex", "codex-1"], ["claude-code", "claude-code:s1"]] as const) {
  test(`${name}: a permit taken for this workspace under a chosen agent id lets the command start, others do not`, async (t) => {
    const d = await startDaemon(t);
    const dir = repository(t);
    const env = name === "codex" ? { ...d.env, LOAD_LOCK_AGENT: agent } : d.env;
    const c = d.client();
    const denied = async (cwd = dir) => {
      const input = { session_id: "s1", cwd, tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "call_1" };
      const { stdout } = await runNode([cliMainPath, "hook", name, "check-command"], { env, input: JSON.stringify(input) });
      return stdout !== "" && JSON.parse(stdout).hookSpecificOutput.permissionDecision === "deny";
    };
    for (const [agentId, cwd, refused] of [
      ["worker-1", dir, false],
      ["worker-1", join(dir, "ui"), false],
      ["worker-1", tempDir("ll-check-else-", t), true],
      ["worker-1", undefined, true],
      ["claude-code:another", dir, true],
      ["hermes:another", dir, true],
      ["proc:1:1", dir, true],
      ["ses_another", dir, true],
      [agent, tempDir("ll-check-else-", t), false],
    ] as const) {
      await c.request("acquire", { agentId, cwd, opKey: "k", reason: "r" });
      const { permitToken } = (await c.request("pending", { agentId })).held[0];
      assert.equal(await denied(), refused, `${agentId} in ${cwd}, claimed`);
      await c.request("mark_started", { permitToken });
      assert.equal(await denied(), refused, `${agentId} in ${cwd}, started`);
      await c.request("release", { permitToken });
    }
    await c.request("acquire", { agentId: "worker-1", cwd: dir, opKey: "k", reason: "r" });
    await c.request("attach_pid", { permitToken: (await c.request("pending", { agentId: "worker-1" })).held[0].permitToken!, pid: spawnSleep(60, t, true).pid! });
    assert.equal(await denied(), true, "the permit is that of another job");
  });
}

test("opencode: the permit that the session took as another agent counts, and other tools are not looked at", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d, "1", repository(t));
  assert.deepEqual(await call.shell("npm test", { tool: "other" }), STARTS);
  assert.equal((await call.shell("npm test")).started, false);
  assert.equal((await call("acquire", { reason: "r", op_key: "k", agent_id: "another" })).state, "granted");
  assert.deepEqual(await call.shell("npm test"), STARTS);
  const c = d.client();
  await c.request("release", { permitToken: (await c.request("pending", { agentId: "another" })).held[0].permitToken! });
  await c.request("acquire", { agentId: "another", opKey: "k2", reason: "r" });
  assert.equal((await call.shell("npm test")).started, false, "the permit that another session took as that agent");
  assert.equal((await call("acquire", { reason: "r", op_key: "k3", agent_id: "another" })).state, "queued");
  assert.equal((await call.shell("npm test")).started, false, "nor while this session waits as that agent");
});

test("opencode: a permit asked for elsewhere counts once the session claims it or starts work under it", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d, "1", repository(t));
  const c = d.client();
  const ask = async (opKey: string) => c.request("acquire", { agentId: "worker", opKey, reason: "r" });
  await ask("k1");
  const permit_token = (await c.request("pending", { agentId: "worker" })).held[0].permitToken!;
  assert.equal((await call.shell("npm test")).started, false);
  await call("mark_started", { permit_token, agent_id: "worker" });
  assert.deepEqual(await call.shell("npm test"), STARTS);

  await ask("k2");
  await c.request("release", { permitToken: permit_token });
  const { offerToken } = (await c.request("pending", { agentId: "worker" })).offers[0];
  assert.equal((await call.shell("npm test")).started, false);
  assert.equal((await call("claim", { offer_token: offerToken, agent_id: "worker" })).entry.state, "held");
  assert.deepEqual(await call.shell("npm test"), STARTS);
});

test("opencode: a reminder goes to the call of its session, whatever the ids of the others", async (t) => {
  const d = await startDaemon(t);
  assert.equal((await runCli(d, ["configure", "--heavy-commands", "remind", "--reason", "r"])).code, 0);
  const { shell } = await openCodeTools(t, d, "1", repository(t));
  const during = async () => assert.deepEqual(await shell("ls", { sessionID: "ses_2" }), STARTS);
  assert.match((await shell("npm test", { during })).told, /without a permit/);
});

test("hermes: two heavy commands under one call id are both told of", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  assert.equal((await runCli(d, ["configure", "--heavy-commands", "remind", "--reason", "r"])).code, 0);
  const call = hermesTools(d, t);
  await call("work_in", { cwd: repository(t) });
  for (let i = 0; i < 2; i++) assert.match((await call("terminal", { id: "call_0", args: { command: "npm test" } })).told, /without a permit/);
});

test("hermes: a permit taken with the CLI from the terminal counts", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const call = hermesTools(d, t);
  await call("work_in", { cwd: repository(t) });
  const { entry } = await call("cli", { args: ["acquire", "--reason", "r", "--op-key", "k"] });
  assert.deepEqual(await call("terminal", { id: "call_1", args: { command: "npm test" } }), STARTS);
  await d.client().request("release", { permitToken: entry.permitToken });
  assert.equal((await call("terminal", { id: "call_1", args: { command: "npm test" } })).started, false);
});

test("hermes: the permit that the session took as another agent counts", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const call = hermesTools(d, t);
  await call("work_in", { cwd: repository(t) });
  const terminal = () => call("terminal", { id: "call_1", args: { command: "npm test" } });
  assert.equal((await terminal()).started, false);
  assert.equal((await call("h_acquire", { reason: "r", op_key: "k", agent_id: "another" }, { session_id: "s1" })).state, "granted");
  assert.deepEqual(await terminal(), STARTS);
});
