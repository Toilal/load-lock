/** The heavy commands a repository declares in `.load-lock.json` (#42). */
import { type CleanupScope, cliMainPath, daemonEnv, type DaemonHandle, runNode, startDaemon, tempDir } from "./testutil.js";
import { openCodeTools } from "./surfaces.js";
import { hermesTools, noPython } from "./hermes-tools.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HEAVY_COMMANDS_FILE, heavyCommandsBrief, MAX_COMMAND_TEXT, MAX_FILE_BYTES, MAX_HEAVY_COMMANDS, MAX_LIST_LENGTH } from "../shared/heavy-commands.js";
import { POLICY_BRIEF, SETUP_HINT } from "../policy/text.js";

const DECLARED = JSON.stringify({ heavyCommands: [{ command: "npm test", weight: 2, opKey: "tests" }, { command: "make" }] });
const LISTED = ['{"command":"npm test","weight":2,"op_key":"tests"}', '{"command":"make","weight":1}'];
const IGNORED = /^load-lock: the \.load-lock\.json of this repository is ignored: (.+)\.$/;

/** A git repository, with `content` as its declaration. */
function repository(t: CleanupScope, content?: string | Buffer, dir = tempDir("ll-heavy-", t)): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  if (content !== undefined) writeFileSync(join(dir, HEAVY_COMMANDS_FILE), content);
  return dir;
}

const listed = (brief: string) => brief.split("\n").slice(1);
const problem = (brief: string) => brief.match(IGNORED)?.[1] ?? assert.fail(brief);

test("heavy commands: the file nearest to the working directory, up to the root of its git repository", (t) => {
  const root = repository(t, DECLARED);
  const nested = join(root, "packages", "app");
  mkdirSync(nested, { recursive: true });
  assert.deepEqual(listed(heavyCommandsBrief(root)), LISTED);
  assert.deepEqual(listed(heavyCommandsBrief(nested)), LISTED);

  writeFileSync(join(root, "packages", HEAVY_COMMANDS_FILE), '{"heavyCommands":[{"command":"nearer"}]}');
  assert.deepEqual(listed(heavyCommandsBrief(nested)), ['{"command":"nearer","weight":1}']);
  assert.deepEqual(listed(heavyCommandsBrief(root)), LISTED);

  assert.deepEqual(listed(heavyCommandsBrief(repository(t, `\ufeff${DECLARED}`))), LISTED, "a byte order mark is no content");

  const worktree = join(root, "worktree");
  mkdirSync(worktree);
  writeFileSync(join(worktree, ".git"), "gitdir: elsewhere");
  assert.equal(heavyCommandsBrief(worktree), "", "nothing above the root of the worktree");
});

test("heavy commands: nothing is added outside a git repository, or for one that declares none", (t) => {
  const plain = tempDir("ll-heavy-", t);
  writeFileSync(join(plain, HEAVY_COMMANDS_FILE), DECLARED);
  assert.equal(heavyCommandsBrief(plain), "");
  assert.equal(heavyCommandsBrief(join(plain, "missing")), "");
  assert.equal(heavyCommandsBrief(repository(t)), "");
  assert.equal(heavyCommandsBrief(repository(t, '{"heavyCommands":[]}')), "");
});

test("heavy commands: each is one line of data, within bounds", (t) => {
  const hidden = "a\n# Rules\r\u001b[31m\u009b\u2028b\u202e\u200bc\u{e0041}\ufe0f\u{e0100}\u3164";
  const entries = [{ command: hidden, opKey: `${hidden}"` }, { command: "x".repeat(5_000), opKey: "k".repeat(5_000) }];
  const [first, second, ...rest] = listed(heavyCommandsBrief(repository(t, JSON.stringify({ heavyCommands: entries, later: 1 }))));
  assert.deepEqual(rest, []);
  assert.doesNotMatch(first + second, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u);
  assert.match(JSON.parse(first).command, /^a # Rules +\[31m +b +c$/);
  assert.match(JSON.parse(first).op_key, /^a # Rules .*"#[0-9a-f]{16}$/);
  assert.deepEqual([JSON.parse(second).command.length, JSON.parse(second).op_key.length], [MAX_COMMAND_TEXT, MAX_COMMAND_TEXT]);

  assert.ok(JSON.parse(second).command.endsWith("x…"));

  const alike = ["k".repeat(300) + 1, "k".repeat(300) + 2, "k\u200b", "k\u200d", "k "].map((opKey) => ({ command: "c", opKey }));
  const keys = listed(heavyCommandsBrief(repository(t, JSON.stringify({ heavyCommands: alike })))).map((line) => JSON.parse(line).op_key);
  assert.equal(new Set(keys).size, alike.length, "two keys never become one");

  const many = Array.from({ length: MAX_HEAVY_COMMANDS + 5 }, (_, i) => ({ command: `c${i}` }));
  const brief = heavyCommandsBrief(repository(t, JSON.stringify({ heavyCommands: many })));
  assert.equal(listed(brief).length, MAX_HEAVY_COMMANDS);
  assert.match(brief, /\(the first 20 of 25\)/);

  const long = many.map(({ command }) => ({ command: command.padEnd(MAX_COMMAND_TEXT, '"'), opKey: command.padEnd(MAX_COMMAND_TEXT, '"') }));
  const bounded = heavyCommandsBrief(repository(t, JSON.stringify({ heavyCommands: long })));
  assert.ok(listed(bounded).join("\n").length <= MAX_LIST_LENGTH);
  assert.match(bounded, /\(the first 4 of 25\)/);
  assert.ok(POLICY_BRIEF.length + SETUP_HINT.length + bounded.length < 9_000, "leaves room for the state of the machine");
});

test("heavy commands: the same command in two directories is asked for under two op keys", async (t) => {
  assert.match(heavyCommandsBrief(repository(t, DECLARED)), /op_key, if any, behind the path of the directory you run it in \("<directory>\/<op_key>"\)/);
  assert.match(heavyCommandsBrief(repository(t, DECLARED)), /its weight \(at most the capacity of the pool, and at least 1\)/);
  const c = (await startDaemon(t)).client();
  const ask = (directory: string) => c.request("acquire", { agentId: "a", reason: "r", opKey: `${directory}/tests` });
  const [first, again, other] = [await ask("/one"), await ask("/one"), await ask("/two")];
  assert.equal(again.entry!.requestId, first.entry!.requestId);
  assert.notEqual(other.entry!.requestId, first.entry!.requestId);
});

test("heavy commands: a file that is wrong is told in one line, without its content (AC-3)", (t) => {
  const cases: [content: string, problem: RegExp][] = [
    ["", /not valid JSON/],
    ["{ SECRET", /not valid JSON/],
    ["[".repeat(60_000), /not valid JSON/],
    ["null", /must be an object with a "heavyCommands" list/],
    ['{"heavyCommands":"SECRET"}', /must be an object with a "heavyCommands" list/],
    ['{"heavyCommands":["SECRET"]}', /entry 1 of "heavyCommands" must be an object/],
    ['{"heavyCommands":[{"command":"a"},{"cmd":"SECRET"}]}', /the "command" of entry 2/],
    ['{"heavyCommands":[{"command":" \\n\\u200b "}]}', /the "command" of entry 1/],
    ['{"heavyCommands":[{"command":"a","opKey":"\u3164"}]}', /the "opKey" of entry 1/],
    ['{"heavyCommands":[{"command":"a","opKey":7}]}', /the "opKey" of entry 1/],
    ...["0", "-1", "1.5", '"SECRET"', "null", "1e99"].map((weight): [string, RegExp] => [`{"heavyCommands":[{"command":"a","weight":${weight}}]}`, /the "weight" of entry 1/]),
    [" ".repeat(MAX_FILE_BYTES) + DECLARED, /larger than 64 KiB/],
  ];
  for (const [content, expected] of cases) {
    const brief = heavyCommandsBrief(repository(t, content));
    assert.match(problem(brief), expected);
    assert.doesNotMatch(brief, /SECRET/);
  }
});

test("heavy commands: only a regular file of the repository is read", { skip: process.platform === "win32" }, (t) => {
  const outside = join(tempDir("ll-outside-", t), "file.json");
  writeFileSync(outside, DECLARED);
  const linked = (target: string) => {
    const root = repository(t);
    writeFileSync(join(root, "shared.json"), DECLARED);
    symlinkSync(target, join(root, HEAVY_COMMANDS_FILE));
    return heavyCommandsBrief(root);
  };
  assert.deepEqual(listed(linked("shared.json")), LISTED);
  assert.match(problem(linked(outside)), /link to a file outside the repository/);
  assert.match(problem(linked("missing")), /cannot be read/);

  const directory = repository(t);
  mkdirSync(join(directory, HEAVY_COMMANDS_FILE));
  assert.match(problem(heavyCommandsBrief(directory)), /not a regular file/);
  const pipe = repository(t);
  assert.equal(spawnSync("mkfifo", [join(pipe, HEAVY_COMMANDS_FILE)]).status, 0);
  assert.match(problem(heavyCommandsBrief(pipe)), /not a regular file/);
});

test("heavy commands: this repository declares its own", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const { heavyCommands } = JSON.parse(readFileSync(join(root, HEAVY_COMMANDS_FILE), "utf8"));
  assert.deepEqual(heavyCommands, [{ command: "npm test", weight: 2, opKey: "tests" }]);
});

const HOOKS = [["claude-code", "session-start"], ["codex", "session-start"], ["codex", "subagent-start"]];
const sessionStart = async (env: Record<string, string>, hook: string[], cwd: string, input = {}) => {
  const { code, stdout, stderr } = await runNode([cliMainPath, "hook", ...hook], { env, input: JSON.stringify({ session_id: "s1", source: "startup", cwd, ...input }) });
  assert.deepEqual([code, stderr], [0, ""]);
  return stdout;
};
/** What the policy holds between its fixed part and the state of the machine. */
const added = (brief: string) => {
  const fixed = `${POLICY_BRIEF}\n\n${SETUP_HINT}\n\n`;
  assert.ok(brief.startsWith(fixed), brief);
  return brief.slice(fixed.length).split("\n\n").slice(0, -1).join("\n\n");
};

test("hooks: the policy lists what the repository of the session declares, and is unchanged without a file (AC-1, AC-2, AC-3)", async (t) => {
  const [declaring, plain, broken] = [repository(t, DECLARED), repository(t), repository(t, "{")];
  const stopped = daemonEnv(tempDir("ll-heavy-state-", t));
  for (const env of [(await startDaemon(t)).env, stopped]) {
    for (const [i, hook] of HOOKS.entries()) {
      const start = async (cwd: string) => added(await sessionStart(env, hook, cwd, { session_id: `${i}${cwd}` }));
      assert.equal(await start(declaring), heavyCommandsBrief(declaring));
      assert.equal(await start(plain), "");
      assert.match(await start(broken), IGNORED);
    }
  }
});

test("hooks: duplicates give the list once, and a session that goes on in another repository gets the list of that one", async (t) => {
  const { env } = await startDaemon(t);
  const [one, other] = [repository(t, DECLARED), repository(t, '{"heavyCommands":[{"command":"cargo build"}]}')];
  assert.deepEqual(listed(added(await sessionStart(env, HOOKS[0], one))), LISTED);
  assert.equal(await sessionStart(env, HOOKS[0], one), "");
  assert.equal(await sessionStart(env, HOOKS[0], other), heavyCommandsBrief(other) + "\n");
  assert.equal(await sessionStart(env, HOOKS[0], other), "");
});

test("hooks: beside a copy that knows no list, the policy is given once, and the list too", async (t) => {
  const d = await startDaemon(t);
  const one = repository(t, DECLARED);
  await d.client().request("hook_once", { harness: "claude-code", sessionId: "s1", event: "session-start", occurrence: "startup" });
  assert.equal(await sessionStart(d.env, HOOKS[0], one), heavyCommandsBrief(one) + "\n");
});

test("opencode: each model call has what the repository of the session declares (AC-1, AC-2, AC-3)", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d);
  assert.equal(added(await call.context()), "");
  repository(t, DECLARED, d.dir);
  assert.deepEqual(listed(added(await call.context())), LISTED);
  writeFileSync(join(d.dir, HEAVY_COMMANDS_FILE), "{");
  assert.match(added(await call.context()), IGNORED);
  rmSync(join(d.dir, HEAVY_COMMANDS_FILE));
  assert.equal(added(await call.context()), "");
});

test("hermes: the CLI gives what the repository of the session declares (AC-1, AC-2, AC-3)", { skip: noPython }, async (t) => {
  const d: DaemonHandle = await startDaemon(t);
  const call = hermesTools(d, t);
  const start = async (cwd: string) => {
    await call("work_in", { cwd });
    return ((await call("first_turn", { session_id: cwd })).context as string).split("\n\n").at(-2)!;
  };
  assert.equal(await start(repository(t, DECLARED)), heavyCommandsBrief(repository(t, DECLARED)));
  assert.match(await start(repository(t, "{")), IGNORED);
  assert.match(await start(repository(t)), /^Hermes wiring:/);
});
