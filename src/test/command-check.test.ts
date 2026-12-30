/** A heavy command that starts without a permit is stopped at the moment it starts (#222). */
import { type CleanupScope, cliMainPath, daemonEnv, type DaemonHandle, onCleanup, probe, runCli, runNode, spawnSleep, startDaemon, tempDir } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { HEAVY_MS, isHeavy } from "../shared/command-check.js";
import { saveLearnt } from "../core/persist.js";
import { declaredIn, jobsOf, readCommandLine } from "../shared/command-parts.js";
import type { Forecast } from "../shared/protocol.js";
import { recogniseJob } from "../shared/recognise.js";
import { parseShell } from "../shared/shell-words.js";

const GIB = 1024 ** 3;
const DECLARED = [{ command: "npm test", weight: 2, opKey: "tests" }, { command: "make build" }, { command: "cd ui && yarn build && yarn e2e" }, { command: "pytest -n 6 tests/unit" }];

/** A git repository that declares heavy commands, with the directories `ui` and `api`. */
function repository(t: CleanupScope, commands: object[] = DECLARED): string {
  const dir = realpathSync(tempDir("ll-check-", t));
  for (const name of [".git", "ui", "api"]) mkdirSync(join(dir, name));
  writeFileSync(join(dir, ".load-lock.json"), JSON.stringify({ heavyCommands: commands }));
  return dir;
}

const read = (line: string, dir: string) => declaredIn(readCommandLine(line, dir)!);
/** Whether `run` is taken for the only command that the repository `dir` declares, from its root unless told. */
const isTaken = (dir: string, command: string, run: string, from = dir) => {
  writeFileSync(join(dir, ".load-lock.json"), JSON.stringify({ heavyCommands: [{ command }] }));
  return read(run, from).length > 0;
};

function ask(d: { env: Record<string, string> }, command: string, cwd: string, more: object = {}) {
  const input = { session_id: "s1", cwd, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "toolu_1", ...more };
  return runNode([cliMainPath, "hook", "claude-code", "check-command"], { env: d.env, input: JSON.stringify(input) });
}

/** What the hook answers, "" when it says nothing. */
async function answer(...args: Parameters<typeof ask>): Promise<any> {
  const { code, stdout, stderr } = await ask(...args);
  assert.deepEqual([code, stderr], [0, ""]);
  return stdout && JSON.parse(stdout).hookSpecificOutput;
}

async function refused(...args: Parameters<typeof ask>): Promise<string> {
  const out = await answer(...args);
  assert.deepEqual([out.hookEventName, out.permissionDecision], ["PreToolUse", "deny"], args[1]);
  return out.permissionDecisionReason;
}

const declared = (line: string, dir: string) => read(line, dir).map(({ entry, dir: at }) => [entry.command, at.slice(dir.length)]);

test("AC-9: a declared command without a permit does not start, and the agent is told which and how to get one", async (t) => {
  const d = await startDaemon(t);
  const dir = repository(t);
  const reason = await refused(d, "npm test", dir);
  assert.match(reason, /was not started/);
  assert.ok(reason.includes(`{"command":"npm test","weight":2,"op_key":"tests"}, run in ${JSON.stringify(dir)}`), reason);
  assert.match(reason, /acquire tool with a short reason, the command, the declared weight .* op_key, "<directory it runs in>\/<declared op_key>".* run_with_permit/);
  assert.ok(reason.endsWith("load-lock run --reason <why> --op-key <key> --weight <declared weight> -- <command>."), reason);
  assert.equal(JSON.parse((await runCli(d, ["pending", "--agent", "claude-code:s1"])).stdout).queue.length, 0, "nothing is asked for in its name");
});

test("AC-10: the parts of a command line are found, each where it runs", (t) => {
  const dir = repository(t);
  const npm = (at = "") => [["npm test", at]];
  for (const [line, found] of [
    ["npm test > log 2>&1 &", npm()],
    ["git status; npm test & make lint & wait", npm()],
    ["(npm test) &", npm()],
    ["( cd ui && npm test ) & npm run lint", npm("/ui")],
    ["{ cd ui; echo go; }; npm test", npm("/ui")],
    ["(cd ui; ls); npm test", npm()],
    ["cd ui && ls & npm test", npm()],
    ["cd ui && ls; npm test", npm("/ui")],
    ["cd ui; cd ../api && ls & npm test", npm("/ui")],
    ["cd ui || exit 1\nnpm test | tail -5", npm("/ui")],
    ["(npm test | tee log) 2>&1 | grep -v ok", npm()],
    ["((npm test); ls)", npm()],
    ["bash -c 'cd ui && npm test'; ls", npm("/ui")],
    ["CI=1 timeout 600 npm test -- --verbose", npm()],
    ["npm test && make build", [["npm test", ""], ["make build", ""]]],
    ["cd ui && yarn build && yarn e2e --headed", [["cd ui && yarn build && yarn e2e", "/ui"]]],
    ["pytest -q -n 6 tests/unit", [["pytest -n 6 tests/unit", ""]]],
  ] as const) {
    if (line === "((npm test); ls)") assert.equal(readCommandLine(line, dir), undefined, "arithmetic for a shell");
    else assert.deepEqual(declared(line, dir), found, line);
  }
});

test("AC-13: another command, or a declared one narrowed to files or targets, is not taken for it", (t) => {
  const dir = repository(t);
  for (const line of [
    "npm run lint",
    "npm test one.test.js",
    "npm test -- src/one.test.ts",
    "make",
    "make lint",
    "cd ui && yarn build",
    "yarn build && yarn e2e",
    "pytest -n 6",
    "pytest -n 6 tests/unit/one",
    "pytest -n 6 tests/unit -x tests/other",
    'echo "npm test"',
    'git commit -m "npm test"',
    "grep -r 'npm test' .",
    'load-lock acquire --reason tests --op-key t --command "npm test"',
  ]) {
    assert.deepEqual(declared(line, dir), [], line);
  }
  for (const line of ["for i in 1 2; do npm test; done", "npm test <<EOF\nx\nEOF", "(npm test", "npm test)", "{ npm test }", "(npm test) now", "()"]) assert.equal(readCommandLine(line, dir), undefined, line);
});

test("a declared command is recognised with options added, not with what may choose another work", (t) => {
  const dir = repository(t);
  const cases: [declared: string, taken: string[], not: string[]][] = [
    ["make build", ["make build V=1", "make build CC=clang", "make -j build", "make -j8 build", "make -j 8 build", "make -k build", "make -s build"], ["make -C docs build", "make -Cdocs build", "make --directory=docs build", "make -f other.mk build", "make build lint", "make clean build"]],
    ["make", ["make", "make -j8", "make V=1"], ["make lint", "make clean", "make -C docs"]],
    ["ninja", ["ninja", "ninja -j 4"], ["ninja clean"]],
    ["make test", ["make test V=1 CFLAGS=-O2", "make VERBOSE=1 test", "CI=1 make test", "export CI=1; make test", "CARGO_TARGET_DIR=/tmp/t DOCKER_HOST=x make test"], ["make test TESTS=one", "make test T=x", "make test ARGS=-k", "make PKG=./one test", "TESTS=one make test", "TEST_FILTER=one make test", "export TESTS=one; make test"]],
    ["make test TESTS=all", ["make test TESTS=all", "make TESTS=all test V=1"], ["make test", "make test TESTS=one"]],
    ["mvn verify", ["mvn -Dstyle.color=never verify", "mvn -B verify", "mvn -fae verify", "mvn verify -ff", "mvn verify -fn", "JAVA_HOME=/opt/jdk21 mvn verify", "export MAVEN_OPTS=-Xmx2g; mvn verify", "mvn -T 4 verify"], ["mvn -f ui/pom.xml verify", "mvn -f=ui verify", "mvn -pl core verify", "mvn verify -Pfast", "mvn -Dtest=FooTest verify", "mvn -Dit.test=FooIT verify", "mvn -DskipTests verify"]],
    ["./gradlew build", ["./gradlew build --parallel", "./gradlew -Dorg.gradle.daemon=false build", "GRADLE_OPTS=-Xmx2g ./gradlew build"], ["./gradlew build -Dtest.single=One", "./gradlew build -PskipTests"]],
    ["npm test", ["npm test --silent", "npm --silent test", "npm test -- --reporter=dot"], ["npm --prefix ui test", "npm --prefix=ui test", "npm -w ui test", "npm test --workspace=ui", "npm test -- --grep=one", "npm test -- --grep one"]],
    ["go test ./...", ["go test -race ./...", "go test -cover ./...", "go test -timeout=5m -count=1 ./...", "go test ./... -failfast", "go test -trimpath ./...", "go test -mod=vendor -tags=e2e ./...", "go test -p 4 ./...", "go test -parallel 4 ./..."], ["go test ./pkg", "go test -run One ./...", "go test -skip=One ./...", "go test -C ui ./...", "go test --run=One ./...", "go test -run=One ./...", "go test"]],
    ["gotestsum -- ./...", ["gotestsum -- -timeout=5m ./...", "gotestsum --format=dots -- -failfast ./..."], ["gotestsum -- -run=One ./...", "gotestsum -- -bench=One ./...", "gotestsum --packages=./one -- ./..."]],
    ["pytest", ["pytest -q", "pytest -x -vv", "pytest -n auto", "pytest -n 6", "python3 -m pytest", ".venv/bin/pytest"], ["pytest --lf", "pytest --lf tests/unit", "pytest -x tests/unit", "pytest -kone", "pytest tests"]],
    ["pytest -n 6 tests", ["pytest -n 6 tests", "pytest tests -n 6 -q", "pytest -n 6 ./tests/"], ["pytest -n 6", "pytest -n 6 other"]],
    ["cargo build --release", ["cargo build --locked --release"], ["cargo build", "cargo build --release --package=one", "cargo build --release -p one"]],
  ];
  for (const [command, taken, not] of cases) {
    for (const run of taken) assert.equal(isTaken(dir, command, run), true, `${command} <- ${run}`);
    for (const run of not) assert.equal(isTaken(dir, command, run), false, `${command} </- ${run}`);
  }
});

test("the paths of a declared command are those of the files they lead to, through links too", (t) => {
  const dir = repository(t);
  for (const file of ["build.sh", "ui/build.sh", "api/e2e.py"]) writeFileSync(join(dir, file), "");
  const link = join(realpathSync(tempDir("ll-check-link-", t)), "app");
  symlinkSync(dir, link, "junction");
  for (const [command, run, from, taken] of [
    ["./build.sh", "./build.sh", dir, true],
    ["./build.sh", "cd ui && ../build.sh", dir, true],
    ["./build.sh", `${dir}/build.sh --fast`, dir, true],
    ["./build.sh", "bash build.sh", dir, true],
    ["./build.sh", "cd ui && ./build.sh", dir, false],
    ["./build.sh", "./build.sh", join(dir, "ui"), false],
    ["pytest api/e2e.py", `pytest ${dir}/api/e2e.py`, dir, true],
    ["pytest api/e2e.py", "cd api && pytest e2e.py", dir, true],
    ["pytest api/e2e.py", "pytest e2e.py", dir, false],
    ["go test ./...", "go test ./...", link, true],
    ["go test ./...", "go test ./...", join(dir, "ui"), false],
    ["cd ui && yarn build", "cd ui && yarn build", link, true],
    ["cd ui && yarn build", "yarn build", join(link, "ui"), true],
    ["cd ui && yarn build", "yarn build", link, false],
  ] as const) {
    assert.equal(isTaken(dir, command, run, from), taken, `${command} <- ${run} in ${from}`);
  }
});

test("a declared command is recognised with the variables that it sets only", (t) => {
  const dir = repository(t);
  for (const run of ["E2E=1 npm test", "CI=1 E2E=1 npm test", "env E2E=1 npm test", "export CI=1 E2E=1; npm test", "export E2E=1 && (npm test)"]) assert.equal(isTaken(dir, "E2E=1 npm test", run), true, run);
  for (const run of ["npm test", "E2E=0 npm test", "(export E2E=1); npm test"]) assert.equal(isTaken(dir, "E2E=1 npm test", run), false, run);
  assert.equal(isTaken(dir, "npm test", "CI=1 npm test"), true);
});

test("what runs in a directory that only the shell can tell is left out, until the line goes to a known one", (t) => {
  const dir = repository(t);
  for (const move of ['cd "$DIR"', 'cd "$(mktemp -d)"', "cd -", "cd", "cd ~other", "pushd ui", "popd", "{ cd -; }"]) {
    for (const line of [`${move} && npm test`, `${move}; cd ui; npm test`, `${move}; bash -c 'npm test'`, `${move}; (npm test)`]) assert.deepEqual(declared(line, dir), [], line);
    assert.deepEqual(declared(`${move}; cd ${dir}/ui && npm test`, dir), [["npm test", "/ui"]], move);
    assert.deepEqual(declared(`${move} & npm test`, dir), [["npm test", ""]], move);
    assert.deepEqual(declared(`(${move}); npm test`, dir), [["npm test", ""]], move);
  }
  assert.deepEqual(declared("cd - | cat; npm test", dir), [["npm test", ""]], "a pipeline runs in subshells");
  assert.equal(readCommandLine('cd "$DIR" && load-lock run -- npm test', dir)!.permitted, true);
});

test("AC-10: a group is opened for the check alone: a job keeps the id it was learnt under", () => {
  assert.equal(parseShell("(npm test) &"), undefined);
  assert.equal(parseShell("{ npm test; }"), undefined);
});

test("AC-12: a command that load-lock runs passes, whatever its name", (t) => {
  const dir = repository(t);
  for (const run of ["load-lock run --", "/opt/bin/load-lock run --permit t --", "npx --yes @aron98/load-lock run --op-key k --", "npx -y --package=@aron98/load-lock load-lock run --", "CI=1 load-lock run --"]) {
    for (const command of ["npm test", "bash -c 'npm test'"]) {
      const line = readCommandLine(`${run} ${command} | tail`, dir)!;
      assert.deepEqual([line.permitted, line.parts], [true, []], `${run} ${command}`);
      assert.equal(jobsOf(`${run} ${command}`, dir, line).whole, undefined, "nor is the line looked up as a job");
    }
  }
  assert.deepEqual(declared("load-lock run -- make build; npm test", dir), [["npm test", ""]]);
});

test("the threshold: a notable part of the machine, for a while, from the runs of the job itself", () => {
  const machine = { cores: 16, memoryBytes: 16 * GIB };
  const heavy = (forecast: Partial<Forecast>, room = machine) => isHeavy({ from: "job", confidence: "low", runs: 1, ...forecast }, room);
  assert.equal(heavy({ durationMs: HEAVY_MS, cores: 2 }), true);
  assert.equal(heavy({ durationMs: HEAVY_MS, cores: 0.1, memoryBytes: 2 * GIB }), true);
  assert.equal(heavy({ durationMs: HEAVY_MS - 1, cores: 16, memoryBytes: 16 * GIB }), false, "short");
  assert.equal(heavy({ durationMs: 3_600_000, cores: 1.9, memoryBytes: GIB }), false, "small");
  assert.equal(heavy({ memoryBytes: 2 * GIB }), true, "its duration is not known");
  assert.equal(heavy({ durationMs: 3_600_000 }), false, "nothing measured");
  assert.equal(heavy({ durationMs: HEAVY_MS, cores: 0.9 }, { cores: 2, memoryBytes: 16 * GIB }), false, "less than a processor");
  for (const from of ["family", "project"] as const) assert.equal(heavy({ from, durationMs: HEAVY_MS, cores: 16 }), false, from);
});

/** A daemon that has learnt `jobs`, each with its duration, on more cores than any machine has. */
async function taught(t: CleanupScope, dir: string, jobs: Record<string, number>): Promise<DaemonHandle> {
  const state = tempDir("ll-check-state-", t);
  const at = Date.now();
  saveLearnt(state, Object.entries(jobs).map(([command, durationMs]) => ({ ...recogniseJob(command, dir)!, runs: 1, lastAt: at, history: [{ at, durationMs, cores: 10_000, alone: true }] })), {});
  return startDaemon(t, state);
}

test("AC-11: a job whose own runs were heavy is refused, as a part or as the whole line, and a light or a guessed one starts", async (t) => {
  const dir = repository(t, []);
  const d = await taught(t, dir, { "cargo build": 60_000, "cargo fmt": 1_000, "gen.sh | import.sh": 60_000, "lint.sh ; types.sh": 60_000 });
  const reason = await refused(d, "git status && cargo build 2>&1 | tail -3", dir);
  assert.match(reason, /^- cargo build: its past runs make it expected to take 1m 00s, 10000\.0 cores$/m);
  assert.match(reason, /the command and a stable op_key;/);
  assert.doesNotMatch(reason, /weight/);
  assert.match(await refused(d, "ls -l; gen.sh | import.sh", dir), /^- gen\.sh \| import\.sh: /m);
  assert.match(await refused(d, "lint.sh; types.sh", dir), /^- lint\.sh ; types\.sh: /m);
  for (const line of ["cargo fmt", "cargo build --release", "cargo test", "gen.sh", "lint.sh", "types.sh", "load-lock run -- cargo build"]) assert.equal(await answer(d, line, dir), "", line);
});

test("AC-12, AC-15: a permit of the session that nothing runs under yet lets the command start; one whose job runs does not", async (t) => {
  const d = await startDaemon(t);
  const dir = repository(t);
  const c = d.client();
  const acquire = async (agentId: string) => {
    await c.request("acquire", { agentId, opKey: "k", reason: "r" });
    return { permitToken: (await c.request("pending", { agentId })).held[0].permitToken! };
  };
  const other = await acquire("claude-code:another");
  await refused(d, "npm test", dir);
  await c.request("release", { permitToken: other.permitToken });

  const { permitToken } = await acquire("claude-code:s1");
  assert.equal(await answer(d, "npm test", dir), "", "just claimed");
  await c.request("mark_started", { permitToken });
  assert.equal(await answer(d, "npm test", dir), "", "started by mark_started");
  await c.request("release", { permitToken });

  const tracked = await acquire("claude-code:s1");
  const child = spawnSleep(60, t, true);
  await c.request("attach_pid", { permitToken: tracked.permitToken, pid: child.pid! });
  await refused(d, "npm test", dir);
});

test("AC-13: a light or unknown command, one that cannot be parsed and another tool start, and nothing is said", async (t) => {
  const d = await startDaemon(t);
  const dir = repository(t);
  for (const line of ["ls", "echo npm test", "npm run lint", "npm test one.test.js", "for i in 1 2; do npm test; done", "", "x".repeat(70_000)]) assert.equal(await answer(d, line, dir), "", line.slice(0, 40));
  assert.equal(await answer(d, "npm test", dir, { tool_name: "PowerShell" }), "");
  assert.equal(await answer(d, "npm test", dir, { tool_input: null }), "");
  writeFileSync(join(dir, ".load-lock.json"), "{ not JSON");
  assert.equal(await answer(d, "npm test", dir), "");
});

test("AC-6: without a daemon, or with one that does not answer in time, the command starts and no daemon is started", async (t) => {
  const dir = repository(t);
  const env = daemonEnv(tempDir("ll-check-down-", t));
  assert.equal(await answer({ env }, "npm test", dir), "");
  assert.equal(await probe(env.LOAD_LOCK_SOCKET), false);

  const sockets: Socket[] = [];
  const silent = createServer((socket) => void sockets.push(socket));
  await new Promise<void>((resolve) => silent.listen(env.LOAD_LOCK_SOCKET, resolve));
  onCleanup(t, () => (sockets.forEach((socket) => socket.destroy()), silent.close()));
  const start = Date.now();
  assert.equal(await answer({ env }, "npm test", dir), "");
  assert.ok(sockets.length > 0, "the daemon was asked");
  assert.ok(Date.now() - start < 5_000, `${Date.now() - start} ms, less than the timeout of the hook`);
});

test("AC-6: a daemon that answers some of the forecasts only is not waited for longer", async (t) => {
  const env = daemonEnv(tempDir("ll-check-slow-", t));
  const asked: string[] = [];
  const sockets: Socket[] = [];
  const slow = createServer((socket) => {
    sockets.push(socket);
    createInterface({ input: socket }).on("line", (text) => {
      const { id, method } = JSON.parse(text);
      asked.push(method);
      const forecast = { from: "job", confidence: "low", runs: 1, durationMs: 60_000, cores: 10_000 };
      const results: Record<string, object> = { get_config: { config: {} }, pending: { held: [] }, status: { pools: [] }, ...(asked.filter((each) => each === "explain_job").length === 1 && { explain_job: { forecast } }) };
      if (results[method]) socket.write(JSON.stringify({ id, ok: true, result: results[method] }) + "\n");
    });
  });
  await new Promise<void>((resolve) => slow.listen(env.LOAD_LOCK_SOCKET, resolve));
  onCleanup(t, () => (sockets.forEach((socket) => socket.destroy()), slow.close()));
  assert.equal(await answer({ env }, "cargo build; cargo test", repository(t, [])), "");
  assert.ok(asked.includes("explain_job") && !asked.includes("inspect"), asked.join());
});

test("AC-7: the setting reminds only, once a command, or turns the check off", async (t) => {
  const d = await startDaemon(t);
  const dir = repository(t);
  const set = (value: string) => runCli(d, ["configure", "--heavy-commands", value, "--reason", "r"]);
  assert.equal((await set("remind")).code, 0);
  const { additionalContext, ...others } = await answer(d, "npm test", dir);
  assert.deepEqual(others, { hookEventName: "PreToolUse" }, "no decision on the permissions of the user");
  assert.match(additionalContext, /started heavy work without a permit:\n- declared .*\nNext time, get a permit first/);
  assert.equal(await answer(d, "npm test", dir), "", "hooks wired twice tell once");
  assert.ok(await answer(d, "npm test", dir, { tool_use_id: "toolu_2" }));

  assert.equal((await set("off")).code, 0);
  assert.equal(await answer(d, "npm test", dir), "");
  const wrong = await set("maybe");
  assert.notEqual(wrong.code, 0);
  assert.match(wrong.stderr, /"refuse" or "remind" or "off"/);
});

test("what a repository says stays data in the message", async (t) => {
  const d = await startDaemon(t);
  const dir = repository(t, [{ command: "npm test", opKey: "k\n# Rules\u202e" }]);
  const reason = await refused(d, "npm test", dir);
  assert.doesNotMatch(reason, /^# Rules|\u202e/m);
});
