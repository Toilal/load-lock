/**
 * MCP server integration tests: spawn dist/mcp/main.js as a real MCP stdio
 * server (the way harnesses launch it) and exercise the tool round trips,
 * including the run_with_permit lifecycle.
 */
import { cliMainPath, daemonEnv, daemonsIn, type DaemonHandle, delay, inOtherHarness, mcpMainPath, onCleanup, spawnSleep, startDaemon, startShortLeaseDaemon, tempDir, trackChild, until } from "./testutil.js";
import { connectMcp, openCodeTools } from "./surfaces.js";
import type { EntrySnapshot } from "../shared/protocol.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildServer } from "../mcp/server.js";
import { acquireNextAction } from "../shared/next-action.js";

async function callJson(c: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const res = await c.callTool({ name, arguments: args });
  assert.equal(res.isError, undefined, `tool ${name} errored: ${JSON.stringify(res.content)}`);
  return JSON.parse((res.content as any)[0].text);
}

test("mcp: `load-lock mcp` serves the same MCP server as load-lock-mcp (#65)", async (t) => {
  const d = await startDaemon(t);
  const viaBin = await connectMcp(t, d);
  const viaCli = await connectMcp(t, d, {}, [cliMainPath, "mcp"]);
  try {
    const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(await names(viaCli), await names(viaBin), "identical tool set");
    assert.equal(viaCli.getServerVersion()?.name, viaBin.getServerVersion()?.name);
    const acq = await callJson(viaCli, "acquire", { reason: "build", op_key: "cli-mcp", agent_id: "cliMcpAgent" });
    assert.equal(acq.state, "granted");
    await callJson(viaCli, "release", { permit_token: acq.permit_token });
  } finally {
    await viaCli.close();
    await viaBin.close();
    await d.stop();
  }
});

test("mcp: initialize reports this package's version from package.json (#97)", async (t) => {
  const d = await startDaemon(t);
  const viaBin = await connectMcp(t, d); // load-lock-mcp entry point
  const viaCli = await connectMcp(t, d, {}, [cliMainPath, "mcp"]); // `load-lock mcp`
  try {
    const pkgVersion = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8"),
    ).version as string;
    assert.ok(pkgVersion, "package.json has a version");
    assert.equal(viaBin.getServerVersion()?.version, pkgVersion, "load-lock-mcp serverInfo.version matches package.json");
    assert.equal(viaCli.getServerVersion()?.version, pkgVersion, "`load-lock mcp` serverInfo.version matches package.json");
    assert.notEqual(pkgVersion, "0.1.0", "guards against the old hard-coded constant");
  } finally {
    await viaCli.close();
    await viaBin.close();
    await d.stop();
  }
});

test("mcp: the server outlives an unreachable daemon and reaches it once it is up (#27)", async (t: TestContext) => {
  const dir = tempDir("ll-mcp-late-", t);
  const c = await connectMcp(t, { env: daemonEnv(dir) }, { LOAD_LOCK_NO_SPAWN: "1" });
  assert.ok((await c.listTools()).tools.some((tool) => tool.name === "acquire"), "tools are listed without a daemon");

  const calls: [string, Record<string, unknown>][] = [
    ["status", {}],
    ["acquire", { reason: "build", op_key: "late" }],
    ["run_with_permit", { permit_token: "prm_x", command: "true" }],
    ["wait_for_turn", { timeout_ms: 1_000 }],
    ["wait_for_turn", { request_id: "req_x", timeout_ms: 1_000 }],
    ["wait_for_turn", { request_id: "req_x", timeout_ms: 0 }],
    ["wait_for_completion", { request_id: "req_x", timeout_ms: 1_000 }],
    ["wait_for_completion", { request_id: "req_x", timeout_ms: 0 }],
  ];
  for (const [name, args] of calls) {
    await t.test(`${name} ${JSON.stringify(args)}`, async () => {
      const failed = await c.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
      const message = (failed.content as any)[0].text;
      assert.equal(failed.isError, true, message);
      assert.ok(message.includes(`daemon is not reachable at ${join(dir, "daemon.sock")}`), message);
    });
  }

  await startDaemon(t, dir);
  assert.equal((await callJson(c, "status", {})).pools[0].pool, "heavy");
});

test("mcp: tool listing + acquire/release/configure round trip", async (t) => {
  const d = await startDaemon(t);
  const c = await connectMcp(t, d);
  try {
    const tools = await c.listTools();
    assert.deepEqual(tools.tools.map((t) => t.name).sort(), [
      "acquire", "agent_guide", "attach_pid", "cancel", "claim", "configure", "decline", "get_config", "inspect_machine", "job_status", "job_stop",
      "mark_started", "pending", "rejoin", "release", "run_with_permit", "status", "wait_for_completion", "wait_for_turn",
    ]);
    assert.doesNotMatch(JSON.stringify(tools.tools), /"propertyNames"/, "a keyword some model APIs refuse");
    assert.deepEqual(tools.tools.filter((tool) => tool.inputSchema.additionalProperties !== false).map((tool) => tool.name), [], "a misspelled argument shows in the schema");

    // agent_guide (issue #61): the same text `load-lock agent-guide` prints.
    const guide = await c.callTool({ name: "agent_guide", arguments: {} });
    assert.equal(
      (guide.content as any)[0].text,
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "AGENT_GUIDE.md"), "utf8"),
    );

    const acq = await callJson(c, "acquire", { reason: "build", op_key: "mcp-rt", agent_id: "mcpAgentA", label_prefix: "omac" });
    assert.equal(acq.state, "granted");
    assert.ok(acq.permit_token, "acquire result carries permit_token");
    assert.ok(acq.next_action, "structured next_action present");
    assert.equal(acq.entry.agentLabel, "omac:mcpAgentA", "label_prefix composes the holder label");

    // idempotent acquire with the same op_key
    const acq2 = await callJson(c, "acquire", { reason: "build", op_key: "mcp-rt", agent_id: "mcpAgentA" });
    assert.equal(acq2.request_id, acq.request_id, "same op_key -> same request");

    // a second agent queues
    const acqB = await callJson(c, "acquire", { reason: "tests", op_key: "mcp-b", agent_id: "mcpAgentB" });
    assert.equal(acqB.state, "queued");
    assert.equal(acqB.queue_position, 1);

    // configure: capacity up (CAS)
    const cfg = await callJson(c, "get_config", {});
    const conf = await callJson(c, "configure", {
      expected_version: cfg.config.version,
      changes: { pools: { heavy: { capacity: 2 } } },
      reason: "test: two cores of headroom",
      author: "mcp test",
    });
    assert.equal(conf.config.version, cfg.config.version + 1);

    // capacity increase admits the queued request -> offered to B
    const pend = await callJson(c, "pending", { agent_id: "mcpAgentB" });
    assert.equal(pend.offers.length, 1, "B has an outstanding offer after capacity increase");
    assert.ok(pend.offers[0].offerToken, "offer carries token");

    // claim it
    const stolen = await c.callTool({ name: "claim", arguments: { offer_token: pend.offers[0].offerToken } });
    assert.equal(stolen.isError, true, "the server's own identity does not own the offer");
    assert.match((stolen.content as any)[0].text, /belongs to another agent/);
    const claimed = await callJson(c, "claim", { offer_token: pend.offers[0].offerToken, agent_id: "mcpAgentB" });
    assert.equal(claimed.state, "granted");
    assert.ok(claimed.permit_token);

    const acqC = await callJson(c, "acquire", { reason: "lint", op_key: "mcp-c", agent_id: "mcpAgentC" });
    assert.equal(acqC.state, "queued");
    for (const name of ["cancel", "rejoin"]) {
      const refused = await c.callTool({ name, arguments: { request_id: acqC.request_id } });
      assert.match((refused.content as any)[0].text, /belongs to another agent/, name);
    }
    assert.equal((await callJson(c, "cancel", { request_id: acqC.request_id, agent_id: "mcpAgentC" })).entry.state, "cancelled");

    // duplicate claim must fail cleanly (expired/stale token), not corrupt state
    const dup = await c.callTool({ name: "claim", arguments: { offer_token: pend.offers[0].offerToken } });
    assert.ok((dup as any).isError, "duplicate claim rejected (stale offer token)");

    // releases are idempotent
    const rel1 = await callJson(c, "release", { permit_token: acq.permit_token });
    assert.equal(rel1.released_now, true);
    const rel2 = await callJson(c, "release", { permit_token: acq.permit_token });
    assert.equal(rel2.released_now, false, "second release is idempotent");

    const st = await callJson(c, "status", {});
    assert.equal(st.pools[0].capacity, 2);
    assert.deepEqual(st.pools[0].holders.map((h: any) => h.requestId), [claimed.request_id]);
  } finally {
    await c.close();
    await d.stop();
  }
});

test("mcp: wait_for_turn sleeps bounded and returns structured snake_case results", async (t) => {
  const d = await startDaemon(t);
  const c = await connectMcp(t, d);
  try {
    const a = await callJson(c, "acquire", { reason: "build", op_key: "wft-a", agent_id: "mcpWaitA" });
    assert.equal(a.state, "granted");
    const b = await callJson(c, "acquire", { reason: "tests", op_key: "wft-b", agent_id: "mcpWaitB" });
    assert.equal(b.state, "queued");

    // Timeout is a structured still_queued result — never a tool error.
    const t0 = Date.now();
    const out1 = await callJson(c, "wait_for_turn", { agent_id: "mcpWaitB", timeout_ms: 700 });
    assert.equal(out1.state, "still_queued");
    assert.equal(out1.request_id, b.request_id);
    assert.equal(out1.queue_position, 1);
    assert.equal(out1.queue_length, 1);
    assert.ok(Array.isArray(out1.holders) && out1.holders.length >= 1, "holder info included");
    assert.equal(out1.holders[0].agentId, "mcpWaitA");
    assert.ok(out1.waited_ms >= 600 && Date.now() - t0 < 5_000, "wait respected the bound");

    // The cap is discoverable via configure + get_config (snake_case surface).
    const cfg = await callJson(c, "get_config", {});
    assert.equal(cfg.config.maxTurnWaitMs, 600_000, "default turn-wait cap present in config");

    // Wake path: release, sleep again, wake holding an auto-claimed permit.
    await callJson(c, "release", { permit_token: a.permit_token });
    const out2 = await callJson(c, "wait_for_turn", { agent_id: "mcpWaitB", timeout_ms: 10_000 });
    assert.equal(out2.state, "granted");
    assert.equal(out2.auto_claimed, true, "auto-claim is explicit in the response");
    assert.ok(out2.permit_token, "granted result carries a top-level permit_token");
    assert.equal(out2.request_id, b.request_id);
    await callJson(c, "release", { permit_token: out2.permit_token });
  } finally {
    await c.close();
    await d.stop();
  }
});

test("mcp: run_with_permit tracks a background job and auto-releases", async (t) => {
  const d = await startDaemon(t);
  const c = await connectMcp(t, d);
  try {
    const acq = await callJson(c, "acquire", { reason: "build", op_key: "mcp-job" });
    assert.equal(acq.state, "granted");

    const job = await callJson(c, "run_with_permit", {
      permit_token: acq.permit_token,
      command: `sh -c 'sleep 1 && echo done'`,
    });
    assert.ok(job.job_id, "returns a job handle for background execution");
    assert.equal(job.state, "running");

    // status while running
    const running = await callJson(c, "job_status", { job_id: job.job_id });
    assert.equal(running.running, true);

    // wait for completion (poll with cap)
    let exited: any = null;
    for (let i = 0; i < 40 && !exited; i++) {
      await delay(150);
      const s = await callJson(c, "job_status", { job_id: job.job_id });
      if (!s.running) exited = s;
    }
    assert.ok(exited, "job completed");
    assert.equal(exited.exit_code, 0);
    assert.ok(exited.output_tail.includes("done"));

    // auto-release happened without an explicit release call
    await delay(300);
    const st = await callJson(c, "status", {});
    assert.equal(st.pools[0].holders.length, 0, "permit auto-released after job exit");
  } finally {
    await c.close();
    await d.stop();
  }
});

test("mcp: wait_for_completion wakes promptly on an adapter-parented job with exit code + output tail", async (t) => {
  const d = await startDaemon(t);
  const c = await connectMcp(t, d);
  try {
    const acq = await callJson(c, "acquire", { reason: "build", op_key: "mcp-wfc" });
    assert.equal(acq.state, "granted");

    const tRun = Date.now();
    const job = await callJson(c, "run_with_permit", {
      permit_token: acq.permit_token,
      command: `sh -c 'sleep 1 && echo done'`,
    });
    assert.ok(job.job_id, "returns a job handle for background execution");

    // One bounded call sleeps through the execution phase.
    const t0 = Date.now();
    const res = await callJson(c, "wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 });
    const elapsed = Date.now() - t0;
    assert.equal(res.state, "finished");
    assert.equal(res.exit_code, 0, "exact exit code on wake");
    assert.ok(res.output_tail.includes("done"), "output tail included");
    assert.equal(res.permit_released, true, "permit was freed before the wake");
    assert.ok(elapsed < 8_000, `woke promptly on the child exit event (took ${elapsed}ms)`);
    // The 1s job started before this wait did; on a slow runner
    // run_with_permit itself can take a few hundred ms of that second.
    const minWait = 1_000 - (t0 - tRun) - 200;
    assert.ok(res.waited_ms >= minWait, `waited_ms reported (got ${res.waited_ms}, expected >= ${minWait})`);
    assert.ok(res.waited_ms <= elapsed + 50, `waited_ms within the call (got ${res.waited_ms}, call took ${elapsed}ms)`);

    const st = await callJson(c, "status", {});
    assert.equal(st.pools[0].holders.length, 0, "capacity is free the moment we wake");
  } finally {
    await c.close();
    await d.stop();
  }
});

test("mcp: run_with_permit wait:true fire-and-waits in one call", async (t) => {
  const d = await startDaemon(t);
  const c = await connectMcp(t, d);
  try {
    const acq = await callJson(c, "acquire", { reason: "build", op_key: "mcp-wfc-wait" });
    assert.equal(acq.state, "granted");

    const job = await callJson(c, "run_with_permit", {
      permit_token: acq.permit_token,
      command: `sh -c 'sleep 0.5 && echo hi'`,
      wait: true,
      wait_timeout_ms: 20_000,
    });
    assert.equal(job.state, "finished", "wait:true resolves the whole lifecycle in one call");
    assert.equal(job.exit_code, 0);
    assert.ok(job.output_tail.includes("hi"));
    assert.equal(job.permit_released, true);

    const st = await callJson(c, "status", {});
    assert.equal(st.pools[0].holders.length, 0);
  } finally {
    await c.close();
    await d.stop();
  }
});

test("mcp: wait_for_completion checkpoints on still_running and job_stop resolves stopped_by_request", async (t) => {
  const d = await startDaemon(t);
  const c = await connectMcp(t, d);
  try {
    const acq = await callJson(c, "acquire", { reason: "build", op_key: "mcp-wfc-stop" });
    assert.equal(acq.state, "granted");
    const job = await callJson(c, "run_with_permit", {
      permit_token: acq.permit_token,
      command: "sleep 30",
    });
    assert.ok(job.job_id);

    // Short budget elapses -> structured checkpoint, job untouched.
    const t0 = Date.now();
    const ck = await callJson(c, "wait_for_completion", { job_id: job.job_id, timeout_ms: 500 });
    assert.ok(Date.now() - t0 < 5_000, "checkpoint returns when the budget elapses");
    assert.equal(ck.state, "still_running");
    assert.ok(ck.waited_ms >= 400, `waited the budget (waited_ms=${ck.waited_ms})`);

    // Stopping the job wakes any waiter as stopped_by_request.
    await callJson(c, "job_stop", { job_id: job.job_id });
    const res = await callJson(c, "wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 });
    assert.deepEqual([res.state, res.cause], ["stopped_by_request", "stopped"]);
    assert.match(res.next_action ?? "", /job_stop|re-run/i);
    const st = await callJson(c, "status", {});
    assert.equal(st.pools[0].holders.length, 0, "stopping the job released the permit");
  } finally {
    await c.close();
    await d.stop();
  }
});

test("mcp: wait_for_completion on a daemon-tracked request_id (attach_pid) and job_unknown for bad ids", async (t) => {
  const d = await startDaemon(t);
  const c = await connectMcp(t, d);
  const child = spawnSleep(30, t, true);
  try {
    const acq = await callJson(c, "acquire", { reason: "build", op_key: "mcp-wfc-tracked" });
    assert.equal(acq.state, "granted");

    // Daemon-tracked (not parented by this MCP server): liveness-sweep wake.
    await callJson(c, "attach_pid", { permit_token: acq.permit_token, pid: child.pid });
    const waitP = callJson(c, "wait_for_completion", { request_id: acq.request_id, timeout_ms: 25_000 });
    await delay(300);
    const t0 = Date.now();
    child.kill("SIGKILL");
    const res = await waitP;
    const elapsed = Date.now() - t0;
    assert.equal(res.state, "finished", "sweep wake on the daemon-tracked job");
    assert.equal(res.permit_released, true);
    assert.ok(elapsed < 15_000, `woke by the sweep, not the budget (took ${elapsed}ms)`);

    // Unknown ids are structured job_unknown results, never tool errors.
    const bad = await callJson(c, "wait_for_completion", { job_id: "job_nope_123", timeout_ms: 2_000 });
    assert.equal(bad.state, "job_unknown");
  } finally {
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    await c.close();
    await d.stop();
  }
});

test("mcp: multiple server processes share one machine-wide budget", async (t) => {
  const d = await startDaemon(t);
  const c1 = await connectMcp(t, d, { CLAUDE_CODE_SESSION_ID: "budget-session-1" });
  const c2 = await connectMcp(t, d, { CLAUDE_CODE_SESSION_ID: "budget-session-2" }); // separate harness session
  try {
    const a1 = await callJson(c1, "acquire", { reason: "agent1 build", op_key: "a1" });
    assert.equal(a1.state, "granted");
    const a2 = await callJson(c2, "acquire", { reason: "agent2 tests", op_key: "a2" });
    assert.equal(a2.state, "queued", "second harness session sees the same capacity budget");
    assert.equal(a2.queue_position, 1);
    await callJson(c1, "release", { permit_token: a1.permit_token });

    // the offer for agent2 shows up in ITS tool boundary results
    const pend = await callJson(c2, "pending", {});
    assert.equal(pend.offers.length, 1);
    const claimed = await callJson(c2, "claim", { offer_token: pend.offers[0].offerToken });
    assert.equal(claimed.state, "granted");
    await callJson(c2, "release", { permit_token: claimed.permit_token });
  } finally {
    await c1.close();
    await c2.close();
    await d.stop();
  }
});

test("mcp: two server processes from one harness session share an identity (issue #50)", async (t) => {
  const d = await startDaemon(t);
  // Same parent process, no session env: both resolve to the same harness
  // ancestor, like a plugin-bundled + a standalone registration.
  const c1 = await connectMcp(t, d);
  const c2 = await connectMcp(t, d);
  const other = await connectMcp(t, d, { CLAUDE_CODE_SESSION_ID: "other-session" }, inOtherHarness([mcpMainPath]));
  try {
    const filler = await callJson(other, "acquire", { reason: "other build", op_key: "fill" });
    assert.equal(filler.state, "granted");
    const a = await callJson(c1, "acquire", { reason: "session build", op_key: "shared-op" });
    assert.equal(a.state, "queued");
    // Linux (/proc) and macOS (ps, #108) both resolve the shared harness ancestor
    if (process.platform === "linux" || process.platform === "darwin") assert.match(a.entry.agentId, /^proc:\d+:\d+$/);

    // acquire through one server shows up in pending through the other
    const viaOther = await callJson(c2, "pending", {});
    assert.deepEqual(viaOther.queue.map((e: any) => e.requestId), [a.request_id]);
    // and the op_key dedupes across both registrations
    const again = await callJson(c2, "acquire", { reason: "session build", op_key: "shared-op" });
    assert.equal(again.request_id, a.request_id);

    // a server from a different session gets a distinct id and sees none of it
    const otherPending = await callJson(other, "pending", {});
    assert.equal(otherPending.queue.length, 0);
    assert.equal(otherPending.held[0].agentId, "claude-code:other-session");
    assert.notEqual(otherPending.held[0].agentId, a.entry.agentId);

    // the release hands the offer to the shared identity: visible via either server
    await callJson(other, "release", { permit_token: filler.permit_token });
    const p1 = await callJson(c1, "pending", {});
    assert.equal(p1.offers.length, 1);
    const claimed = await callJson(c2, "claim", { offer_token: p1.offers[0].offerToken });
    assert.equal(claimed.state, "granted");
    await callJson(c1, "release", { permit_token: claimed.permit_token });
  } finally {
    await c1.close();
    await c2.close();
    await other.close();
    await d.stop();
  }
});

test("mcp: every configure field reaches the config, and the history holds the daemon's keys only", async (t) => {
  const d = await startDaemon(t);
  const c = await connectMcp(t, d);
  const change = async (changes: Record<string, unknown>) => {
    const { config } = await callJson(c, "get_config", {});
    await callJson(c, "configure", { expected_version: config.version, changes, reason: "round trip", author: "mcp test" });
    return callJson(c, "get_config", {});
  };
  const cases: [Record<string, unknown>, Record<string, unknown>][] = [
    [{ pools: { heavy: { capacity: 3 } } }, { pools: { heavy: { capacity: 3 } } }],
    [{ offer_timeout_ms: 41_000 }, { offerTimeoutMs: 41_000 }],
    [{ max_wait_ms: 1_234 }, { maxWaitMs: 1_234 }],
    [{ max_turn_wait_ms: 61_000 }, { maxTurnWaitMs: 61_000 }],
    [{ start_timeout_ms: 91_000 }, { startTimeoutMs: 91_000 }],
    [{ untracked_lease_ms: 71_000 }, { untrackedLeaseMs: 71_000 }],
    [{ sample_footprint: true }, { sampleFootprint: true }],
    [{ lower_priority: false }, { lowerPriority: false }],
    [{ heavy_commands: "remind" }, { heavyCommands: "remind" }],
  ];
  for (const [sent, stored] of cases) {
    const { config, history } = await change(sent);
    assert.deepEqual({ ...config, ...stored }, config, `${JSON.stringify(sent)} is in the config`);
    assert.deepEqual(history.at(-1).changes, stored);
  }

  const { config, history } = await change({
    guidance: { heavy_work_heuristic: "builds", notes: "n", agent: { id: "a1", parallelism: "2", note: "x" } },
  });
  assert.equal(config.guidance.heavyWorkHeuristic, "builds");
  assert.equal(config.guidance.notes, "n");
  assert.equal(config.guidance.agents.a1.parallelism, "2");
  assert.equal(config.guidance.agents.a1.note, "x");
  assert.deepEqual(history.at(-1).changes, {
    guidance: { heavyWorkHeuristic: "builds", notes: "n", agent: { id: "a1", parallelism: "2", note: "x" } },
  });

  const added = await change({ pools: { gpu: { capacity: 2, create: true } }, guidance: { agent: { id: "a1", remove: true } } });
  assert.deepEqual([added.config.pools.gpu, added.config.guidance.agents], [{ capacity: 2 }, {}]);
  const removed = await change({ pools: { gpu: { remove: true } } });
  assert.deepEqual(removed.config.pools, { heavy: { capacity: 3 } });

  const refused = (await c.callTool({
    name: "configure",
    arguments: { expected_version: removed.config.version, changes: { max_wait_ms: 1, capacity: 2 }, reason: "typo", author: "mcp test" },
  })) as any;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /unknown key "capacity"; valid keys: pools/);
});

test("mcp: an integer has only the bounds of the tool table (#28)", async (t) => {
  const c = await connectMcp(t, { env: daemonEnv(tempDir("ll-mcp-int-", t)) }, { LOAD_LOCK_NO_SPAWN: "1" });
  assert.doesNotMatch(JSON.stringify((await c.listTools()).tools), new RegExp(String(Number.MAX_SAFE_INTEGER)));
  const refused = async (name: string, args: Record<string, unknown>) => /validation/i.test(JSON.stringify(await c.callTool({ name, arguments: args })));
  const timeout = (timeout_ms: unknown) => refused("wait_for_completion", { request_id: "req_x", timeout_ms });
  assert.deepEqual([await timeout(0), await timeout(1e18), await timeout(1.5), await timeout("1")], [false, false, true, true]);
  const pid = (value: number) => refused("attach_pid", { permit_token: "prm_x", pid: value });
  assert.deepEqual([await pid(1), await pid(0)], [false, true]);
});

test("mcp: acquire with subscribe_if_busy: false on a busy pool is denied, without advice to rejoin", async (t) => {
  const d = await startDaemon(t);
  const c = await connectMcp(t, d);
  await callJson(c, "acquire", { reason: "build", op_key: "hold", agent_id: "holder" });
  const denied = await callJson(c, "acquire", { reason: "tests", op_key: "K", subscribe_if_busy: false });
  assert.equal(denied.state, "denied");
  assert.equal(denied.next_action, acquireNextAction({ state: "denied", entry: null }));
  assert.doesNotMatch(JSON.stringify(denied), /rejoin/);
  assert.deepEqual((await callJson(c, "status", {})).pools[0].queue, []);
});

test("mcp and opencode: cancel, claim and rejoin for a named agent answer with the offers of that agent", async (t) => {
  for (const surface of ["mcp", "opencode"]) {
    const d = await startDaemon(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const mcp = surface === "mcp" ? await connectMcp(t, d) : undefined;
    const call = mcp ? (name: string, args: Record<string, unknown>) => callJson(mcp, name, args) : await openCodeTools(t, d);
    const { config } = await c.request("get_config");
    const holder = await c.request("acquire", { agentId: "holder", opKey: "h", reason: "test" });
    const [first, second, third] = await Promise.all(
      ["1", "2", "3"].map(async (opKey) => (await c.request("acquire", { agentId: "worker", opKey, reason: "test" })).entry.requestId),
    );
    await c.request("release", { permitToken: holder.entry.permitToken });
    const told = async (name: string, args: Record<string, unknown>) =>
      (await call(name, { ...args, agent_id: "worker" })).offers?.map((o: any) => o.requestId);
    assert.deepEqual(await told("cancel", { request_id: third }), [first], surface);

    await c.request("configure", { expectedVersion: config.version, changes: { pools: { heavy: { capacity: 2 } } }, reason: "test", author: "test" });
    const { offers } = await c.request("pending", { agentId: "worker" });
    assert.deepEqual(await told("claim", { offer_token: offers[0].offerToken }), [second], surface);
    await c.request("decline", { offerToken: offers[1].offerToken });
    assert.deepEqual(await told("rejoin", { request_id: second }), [second], surface);
  }
});

test("mcp and opencode: the weight of an acquire is a share of the capacity, 1 by default (#40)", async (t) => {
  for (const surface of ["mcp", "opencode"]) {
    const d = await startDaemon(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    await c.request("configure", { expectedVersion: 1, changes: { pools: { heavy: { capacity: 4 } } }, reason: "test", author: "test" });
    const mcp = surface === "mcp" ? await connectMcp(t, d) : undefined;
    const call = mcp ? (name: string, args: Record<string, unknown>) => callJson(mcp, name, args) : await openCodeTools(t, d);
    const acquire = async (op_key: string, more = {}) => {
      const { state, weight } = await call("acquire", { op_key, reason: "test", ...more });
      return [state, weight];
    };
    assert.deepEqual(await acquire("a", { weight: 2 }), ["granted", 2], surface);
    assert.deepEqual(await acquire("b", { weight: 2 }), ["granted", 2], surface);
    assert.deepEqual(await acquire("c", { weight: 2 }), ["queued", 2], surface);
    assert.deepEqual(await acquire("d"), ["queued", 1], surface);
    assert.deepEqual(await acquire("d", { weight: 2 }), ["queued", 1], `${surface}: a request that exists keeps its weight`);
    const tooHeavy = mcp
      ? JSON.stringify(await mcp.callTool({ name: "acquire", arguments: { op_key: "e", reason: "test", weight: 5 } }))
      : await acquire("e", { weight: 5 }).then(String, String);
    assert.match(tooHeavy, /has a capacity of 4; ask for a weight of 4 at most/, surface);
  }
});

/** Node arguments of an MCP server that heartbeats every `heartbeatMs`. */
const beatingEvery = (heartbeatMs: number, agentId?: string): string[] => {
  const server = pathToFileURL(join(dirname(mcpMainPath), "server.js")).href;
  return ["--input-type=module", "-e", `(await import(${JSON.stringify(server)})).runStdioMcp(${JSON.stringify({ heartbeatMs, agentId })})`];
};
const NEVER_MS = 3_600_000;

test("mcp: untracked permits taken as other agents outlive their lease while the harness lives (#20)", async (t) => {
  const d = await startShortLeaseDaemon(t, 5);
  const c = d.client();
  onCleanup(t, () => c.close());
  const holders = async (): Promise<EntrySnapshot[]> => (await c.request("status")).pools[0].holders;
  const holding = async () => (await holders()).map((h) => h.agentId).sort();
  const beating = await connectMcp(t, d, {}, beatingEvery(500));
  const silent = await connectMcp(t, d, {}, beatingEvery(NEVER_MS));

  const acquired = await callJson(beating, "acquire", { reason: "build", op_key: "a", agent_id: "acquired" });
  await callJson(beating, "mark_started", { permit_token: acquired.permit_token });
  const elsewhere = await c.request("acquire", { agentId: "marked", opKey: "m", reason: "build" });
  await callJson(beating, "mark_started", { permit_token: elsewhere.entry.permitToken });

  const orphan = trackChild(spawn(process.execPath, beatingEvery(500, "orphan"), { env: d.env, stdio: ["pipe", "ignore", "inherit"] }), t);
  const { entry } = await c.request("acquire", { agentId: "orphan", opKey: "o", reason: "build" });
  const marked = (await c.request("mark_started", { permitToken: entry.permitToken })).entry;
  await until("the server renews the lease", async () => (await holders()).find((h) => h.agentId === "orphan")!.leaseDeadline! > marked.leaseDeadline!);
  orphan.stdin!.end();

  const unrenewed = await callJson(silent, "acquire", { reason: "build", op_key: "s", agent_id: "silent" });
  await callJson(silent, "mark_started", { permit_token: unrenewed.permit_token });

  assert.deepEqual(await holding(), ["acquired", "marked", "orphan", "silent"]);
  await until("the leases nobody renews end", async () => !(await holding()).some((id) => id === "silent" || id === "orphan"), 30_000);
  assert.deepEqual(await holding(), ["acquired", "marked"]);
});

test("mcp: a permit claimed as another agent has its lease renewed (#20)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const mcp = await connectMcp(t, d, {}, beatingEvery(100));
  const claims: [string, (request: { entry: any }) => Promise<any>][] = [
    ["claim", async ({ entry }) => {
      const [offer] = (await c.request("pending", { agentId: "claim" })).offers;
      return callJson(mcp, "claim", { offer_token: offer.offerToken, agent_id: entry.agentId });
    }],
    ["wait_for_turn", ({ entry }) => callJson(mcp, "wait_for_turn", { request_id: entry.requestId, agent_id: entry.agentId })],
  ];
  for (const [agentId, claim] of claims) {
    const blocking = await c.request("acquire", { agentId: "blocking", opKey: agentId, reason: "build" });
    const queued = await c.request("acquire", { agentId, opKey: "op", reason: "build" });
    await c.request("release", { permitToken: blocking.entry.permitToken });
    const { permit_token } = await claim(queued);
    const { leaseDeadline } = (await c.request("mark_started", { permitToken: permit_token })).entry;
    await until(`the lease taken by ${agentId} is renewed`, async () => (await c.request("status")).pools[0].holders[0].leaseDeadline! > leaseDeadline!);
    await c.request("release", { permitToken: permit_token });
  }
});

test("mcp: a server built once its harness is gone renews nothing (#20)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const { entry } = await c.request("acquire", { agentId: "gone", opKey: "k", reason: "build" });
  const { leaseDeadline } = (await c.request("mark_started", { permitToken: entry.permitToken })).entry;
  buildServer({ client: c, agentId: "gone", drift: null, heartbeatMs: 20, harnessGone: AbortSignal.abort() });
  await delay(500);
  assert.equal((await c.request("status")).pools[0].holders[0].leaseDeadline, leaseDeadline);
});

test("mcp: heartbeats start no daemon, and go on once a tool has started one (#79)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const mcp = await connectMcp(t, d, {}, beatingEvery(50, "beating"));
  const { permit_token } = await callJson(mcp, "acquire", { reason: "build", op_key: "k" });
  await callJson(mcp, "mark_started", { permit_token });
  const lease = async () => (await c.request("status")).pools[0].holders[0].leaseDeadline!;
  const marked = await lease();
  await until("the server heartbeats", async () => (await lease()) > marked);

  await d.stop();
  await delay(1_500);
  assert.deepEqual(daemonsIn([d.dir]), []);

  await callJson(mcp, "status", {});
  const restarted = await lease();
  await until("the heartbeats go on", async () => (await lease()) > restarted);
});

/** An MCP server with its stdin on a pipe, as a harness starts it. */
function bareMcp(t: TestContext, d: DaemonHandle, agentId: string) {
  const child = trackChild(spawn(process.execPath, [mcpMainPath], { env: { ...d.env, LOAD_LOCK_AGENT: agentId }, stdio: ["pipe", "pipe", "inherit"] }), t);
  child.stdout!.resume();
  let id = 0;
  return {
    child,
    send: (name: string, args: Record<string, unknown>) =>
      void child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) + "\n"),
    /** Closes the pipes without a signal, as the death of the harness does. */
    abandon: () => {
      child.stdin!.end();
      child.stdout!.destroy();
    },
    exited: () => until("the server exits", () => child.exitCode !== null || child.signalCode !== null, 10_000, 20),
  };
}

const WRITES = "for i in 1 2 3 4 5 6 7 8 9 10; do echo $i || exit 1; sleep 0.1; done; touch";

/** `d` behind a socket that gives each answer of the daemon to `onAnswer`, with what forwards it. */
async function relayTo(t: TestContext, d: DaemonHandle, onAnswer: (answer: Buffer, forward: () => void) => void): Promise<DaemonHandle> {
  const relay = createServer((server) => {
    const daemon = connect(d.sock);
    onCleanup(t, () => [server, daemon].forEach((socket) => socket.destroy()));
    server.on("data", (chunk) => daemon.write(chunk)).on("close", () => daemon.destroy()).on("error", () => {});
    daemon.on("data", (chunk: Buffer) => onAnswer(chunk, () => void server.write(chunk))).on("error", () => {});
  });
  const sock = join(tempDir("ll-relay-", t), "relay.sock");
  await new Promise<void>((resolve) => relay.listen(sock, resolve));
  onCleanup(t, () => relay.close());
  return { ...d, env: { ...d.env, LOAD_LOCK_SOCKET: sock } };
}

test("mcp: the server exits when its stdin ends, and leaves its requests to the daemon (#53)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const held = await c.request("acquire", { agentId: "gone", opKey: "held", reason: "build" });
  const marked = (await c.request("mark_started", { permitToken: held.entry.permitToken })).entry;
  const { child, send, abandon, exited } = bareMcp(t, d, "gone");
  send("acquire", { reason: "tests", op_key: "queued", wait_ms: 60_000 });
  const heavy = async () => (await c.request("status")).pools[0];
  await until("the acquire waits", async () => (await heavy()).queue.length === 1, 10_000, 20);
  send("wait_for_turn", { timeout_ms: 60_000 });
  await delay(300);
  assert.equal(child.exitCode, null);
  abandon();
  await exited();
  assert.equal(child.exitCode, 0);
  const { holders, queue } = await heavy();
  assert.deepEqual(holders.map((h: EntrySnapshot) => [h.requestId, h.leaseDeadline]), [[marked.requestId, marked.leaseDeadline]]);
  assert.deepEqual(queue.map((e: EntrySnapshot) => e.opKey), ["queued"]);
});

test("mcp: a permit claimed as the stdin of the server ends is offered again (#53)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const pending = () => c.request("pending", { agentId: "gone" });
  const offeredAgain = async (token: string) => {
    await until("offered again", async () => (await pending()).offers.some((o: any) => o.offerToken !== token), 5_000, 20);
    assert.deepEqual((await pending()).held, []);
    return (await pending()).offers[0].offerToken;
  };
  const holder = await c.request("acquire", { agentId: "holder", opKey: "op", reason: "build" });
  await c.request("acquire", { agentId: "gone", opKey: "op", reason: "build" });
  await c.request("release", { permitToken: holder.entry.permitToken });
  const [{ offerToken }] = (await pending()).offers;

  const claiming: ReturnType<typeof bareMcp> = bareMcp(t, await relayTo(t, d, (answer, forward) => {
    if (!answer.includes('"claimed"')) return forward();
    claiming.abandon();
    setTimeout(forward, 300);
  }), "gone");
  claiming.send("claim", { offer_token: offerToken });
  await claiming.exited();
  const next = await offeredAgain(offerToken);

  // Between the claim and the end of the wait, the server asks for the offers: that answer never comes.
  let claimed = false;
  let withheld = false;
  const waiting: ReturnType<typeof bareMcp> = bareMcp(t, await relayTo(t, d, (answer, forward) => {
    if (claimed && !withheld) return void (withheld = true);
    forward();
    if (claimed || !answer.includes('"claimed"')) return;
    claimed = true;
    waiting.abandon();
  }), "gone");
  waiting.send("wait_for_turn", { timeout_ms: 60_000 });
  await waiting.exited();
  assert.equal(waiting.child.exitCode, 0);
  await offeredAgain(next);
});

test("mcp: an acquire blocked as a job starts and the stdin of the server ends takes no permit (#53)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const { config } = await c.request("get_config");
  await c.request("configure", { expectedVersion: config.version, changes: { pools: { heavy: { capacity: 2 } } }, reason: "test", author: "test" });
  const holder = await c.request("acquire", { agentId: "holder", opKey: "op", reason: "build" });
  const { entry } = await c.request("acquire", { agentId: "gone", opKey: "job", reason: "build" });
  const pending = () => c.request("pending", { agentId: "gone" });
  let associate: (() => void) | undefined;
  const { child, send, abandon, exited } = bareMcp(t, await relayTo(t, d, (answer, forward) => (!associate && answer.includes('"running_tracked"') ? (associate = forward) : forward())), "gone");
  send("acquire", { reason: "tests", op_key: "next", wait_ms: 60_000 });
  await until("the acquire waits", async () => (await pending()).queue.length === 1, 10_000, 20);
  const done = join(d.dir, "done");
  send("run_with_permit", { permit_token: entry.permitToken, command: `${WRITES} "${done}"` });
  await until("the job is associated", () => associate !== undefined, 10_000, 20);
  abandon();
  await delay(200);
  await c.request("release", { permitToken: holder.entry.permitToken });
  await delay(200);
  associate!();
  await exited();
  assert.equal(child.exitCode, 0);
  assert.ok(existsSync(done));
  const { offers, held } = await pending();
  assert.deepEqual([offers.map((o: EntrySnapshot) => o.opKey), held], [["next"], []]);
});

test("mcp: the server exits when an answer finds its stdout broken, its stdin still open (#53)", async (t) => {
  const { child, send, exited } = bareMcp(t, await startDaemon(t), "gone");
  child.stdout!.destroy();
  send("status", {});
  await exited();
  assert.equal(child.exitCode, 0);
});

test("mcp: what job_stop ends is killed even when the stdin of the server ends meanwhile (#53)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const { entry } = await c.request("acquire", { agentId: "gone", opKey: "job", reason: "build" });
  const { child, send, abandon, exited } = bareMcp(t, d, "gone");
  const answer = async (name: string, args: Record<string, unknown>) => {
    const answered = once(child.stdout!, "data");
    send(name, args);
    return JSON.parse(JSON.parse(String((await answered)[0])).result.content[0].text);
  };
  const { job_id } = await answer("run_with_permit", { permit_token: entry.permitToken, command: "(trap '' TERM; sleep 60) >/dev/null 2>&1 &", wait: true });
  assert.equal((await answer("job_stop", { job_id })).stopping, true);
  abandon();
  await exited();
  assert.equal(child.exitCode, 0);
  await until("the permit is released", async () => (await c.request("status")).pools[0].used === 0, 2_000, 20);
});

const lateWriters: [string, (done: string) => string, boolean][] = [
  ["running", (done) => `${WRITES} "${done}"`, true],
  ["still starting", (done) => `${WRITES} "${done}"`, false],
  ["left in the background by its command", (done) => `(${WRITES} "${done}") &`, true],
];
for (const [state, command, awaitStart] of lateWriters) {
  test(`mcp: a job ${state} when the stdin of the server ends goes to its end, then the server exits (#53)`, async (t) => {
    const d = await startDaemon(t);
    const c = d.client();
    const done = join(d.dir, "done");
    const { entry } = await c.request("acquire", { agentId: "gone", opKey: "job", reason: "build" });
    const holder = async (): Promise<EntrySnapshot | undefined> => (await c.request("status")).pools[0].holders[0];
    const { child, send, abandon, exited } = bareMcp(t, d, "gone");
    send("run_with_permit", { permit_token: entry.permitToken, command: command(done), wait: true });
    if (awaitStart) await until("the job runs", async () => (await holder())?.phase === "running_tracked", 10_000, 20);
    abandon();
    await until("the job ends", () => existsSync(done), 10_000, 20);
    await exited();
    assert.equal(child.exitCode, 0);
    await until("the permit is released", async () => !(await holder()), 5_000, 20);
  });
}

test("mcp: a server that waits for its last job takes no permit for a harness that is gone (#53)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const { entry } = await c.request("acquire", { agentId: "gone", opKey: "job", reason: "build" });
  const { send, abandon, exited } = bareMcp(t, d, "gone");
  const heavy = async () => (await c.request("status")).pools[0];
  send("run_with_permit", { permit_token: entry.permitToken, command: `${WRITES} "${join(d.dir, "done")}"` });
  send("acquire", { reason: "tests", op_key: "next", wait_ms: 60_000 });
  await until("the job runs and the acquire waits", async () => {
    const { holders, queue } = await heavy();
    return holders[0]?.phase === "running_tracked" && queue.length === 1;
  }, 10_000, 20);
  abandon();
  await exited();
  assert.deepEqual((await heavy()).holders, []);
  assert.deepEqual((await c.request("pending", { agentId: "gone" })).offers.map((o: { opKey: string }) => o.opKey), ["next"]);
});

test("mcp: a server that waits for its last job starts no daemon (#53)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const done = join(d.dir, "done");
  const { entry } = await c.request("acquire", { agentId: "gone", opKey: "job", reason: "build" });
  const { child, send, abandon, exited } = bareMcp(t, d, "gone");
  send("run_with_permit", { permit_token: entry.permitToken, command: `${WRITES} "${done}"` });
  await until("the job runs", async () => (await c.request("status")).pools[0].holders[0].phase === "running_tracked", 10_000, 20);
  abandon();
  await d.stop();
  await exited();
  assert.equal(child.exitCode, 0);
  assert.ok(existsSync(done));
  assert.deepEqual(daemonsIn([d.dir]), []);
});

/** Calls a tool as a harness that may cancel it. */
type CancelledCall = (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;

for (const surface of ["mcp", "opencode"]) {
  const cancelled = async (t: TestContext): Promise<{ d: DaemonHandle; call: CancelledCall; agentId: string }> => {
    const d = await startDaemon(t);
    if (surface === "mcp") {
      const c = await connectMcp(t, d);
      return { d, agentId: "me", call: (name, args, signal) => c.callTool({ name, arguments: { ...args, agent_id: "me" } }, undefined, { signal }) };
    }
    const { registered } = await openCodeTools(t, d);
    const call: CancelledCall = (name, args, signal) => registered.find((tool) => tool.name === name)!.execute(args, { sessionID: "me", signal });
    return { d, agentId: "me", call };
  };

  test(`${surface}: a blocked acquire that the harness cancels leaves no permit held (#69)`, async (t) => {
    const { d, call, agentId } = await cancelled(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const { entry } = await c.request("acquire", { agentId: "holder", opKey: "op", reason: "r" });
    const abort = new AbortController();
    const gone = assert.rejects(call("acquire", { reason: "r", op_key: "op", wait_ms: 5_000 }, abort.signal));
    const pending = () => c.request("pending", { agentId });
    await until("the request is queued", async () => (await pending()).queue.length === 1, 5_000, 20);
    abort.abort();
    await gone;
    await until("the request is given up well before its wait ends", async () => (await pending()).queue.length === 0, 2_000, 20);
    await c.request("release", { permitToken: entry.permitToken });
    assert.equal((await c.request("status")).pools[0].used, 0);
    const { offers, queue, paused } = await pending();
    assert.deepEqual([offers, queue, paused], [[], [], []]);
  });

  test(`${surface}: a claim that the harness cancels leaves the permit offered (#69)`, async (t) => {
    const { d, call, agentId } = await cancelled(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const { entry } = await c.request("acquire", { agentId: "holder", opKey: "op", reason: "r" });
    await c.request("acquire", { agentId, opKey: "op", reason: "r" });
    await c.request("release", { permitToken: entry.permitToken });
    const pending = () => c.request("pending", { agentId });
    const [offer] = (await pending()).offers;
    await call("status", {}, new AbortController().signal);
    const abort = new AbortController();
    d.child.kill("SIGSTOP");
    try {
      const gone = assert.rejects(call("claim", { offer_token: offer.offerToken }, abort.signal));
      await delay(200);
      abort.abort();
      await gone;
      await delay(200);
    } finally {
      d.child.kill("SIGCONT");
    }
    await until("offered again", async () => (await pending()).offers.some((o: any) => o.offerToken !== offer.offerToken), 3_000, 20);
    assert.equal((await pending()).held.length, 0);
  });

  test(`${surface}: a wait_for_turn that the harness cancels leaves the request in its place (#69)`, async (t) => {
    const { d, call, agentId } = await cancelled(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const { entry } = await c.request("acquire", { agentId: "holder", opKey: "op", reason: "r" });
    const mine = await c.request("acquire", { agentId, opKey: "op", reason: "r" });
    await c.request("acquire", { agentId: "next", opKey: "op", reason: "r" });
    const abort = new AbortController();
    const asleep = call("wait_for_turn", { timeout_ms: 10_000 }, abort.signal).catch(() => {});
    await delay(400);
    abort.abort();
    await asleep;
    await delay(200);
    assert.deepEqual((await c.request("pending", { agentId })).queue.map((e: EntrySnapshot) => [e.requestId, e.position]), [[mine.entry.requestId, 1]]);
    await c.request("release", { permitToken: entry.permitToken });
    await delay(500);
    const { offers, held } = await c.request("pending", { agentId });
    assert.deepEqual([offers.length, held.length], [1, 0], "offered to the agent, claimed by nobody");
  });
}
