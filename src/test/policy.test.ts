/** The texts that teach agents, compared with the tools and with one another (#17). */
import { cliMainPath, homeEnv, runNode, startDaemon, tempDir } from "./testutil.js";
import { connectMcp } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../cli/args.js";
import { releaseNote, START_WORK } from "../shared/next-action.js";
import type { EntrySnapshot } from "../shared/protocol.js";
import { AGENT_TOOLS, BASH_POLICY_BRIEF, POLICY_BRIEF, policyBrief, sharedRules, shortPolicy } from "../policy/text.js";
import { poolsBrief } from "../shared/pool-names.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const quoted = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const toolsIn = (text: string) => [...new Set(quoted(text).filter((word) => !word.startsWith("load-lock ")))];
const STARTERS = ["run_with_permit", "attach_pid", "mark_started"];

const hermesTool = (name: string) => `load_lock_${name}`;
const hermesBrief = () => read("plugins/hermes/policy.py").match(/^POLICY_BRIEF = """([^]*?)"""/m)![1];

test("policy: every tool the brief and the installed sections name is a registered MCP tool", async (t) => {
  const mcp = await connectMcp(t, await startDaemon(t));
  const registered = (await mcp.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual([...AGENT_TOOLS].sort(), registered.sort());
  for (const text of [POLICY_BRIEF, shortPolicy()]) {
    const named = toolsIn(text);
    assert.deepEqual(named.filter((name) => !registered.includes(name)), []);
    for (const name of [...STARTERS, "inspect_machine", "wait_for_completion", "pending"]) assert.ok(named.includes(name), `${name} is not named`);
  }
});

test("policy: the commands the texts give are accepted by the CLI", () => {
  for (const text of [POLICY_BRIEF, BASH_POLICY_BRIEF, shortPolicy()]) {
    const commands = quoted(text).filter((word) => word.startsWith("load-lock "));
    assert.ok(commands.length > 0);
    for (const command of commands) {
      const { name, values, error } = parseArgs(command.split(" && ")[0].split(" ").slice(1));
      assert.equal(error, undefined, command);
      if (name === "wait") assert.ok(values.id ?? values.job, `${command} needs a request id`);
    }
  }
});

test("policy: the brief of the Hermes plugin is the shared one, with the names of its tools", () => {
  const expected = policyBrief({
    tool: hermesTool,
    cli: false,
    offers: 'in the "pending" of a result; call `load_lock_pending` between light tasks, since not every tool shows it',
    guide: "the `load_lock_agent_guide` tool, or the \"load-lock\" plugin skill via skill_view('load-lock:agent-guide').",
  });
  assert.equal(flat(hermesBrief()), flat(expected));
  const startWork = START_WORK.replace(/run_with_permit|attach_pid|mark_started/g, hermesTool);
  assert.ok(read("plugins/hermes/tools.py").includes(`_START_WORK = "${startWork}"`), startWork);
  const schemas = [...read("plugins/hermes/schemas.py").matchAll(/^ {4}"(load_lock_[a-z_]+)": \{/gm)].map((m) => m[1]);
  assert.deepEqual(toolsIn(hermesBrief()).filter((name) => !schemas.includes(name)), []);
});

test("policy: no text has a blocking command marked as started only once it has ended", () => {
  const takenBack = releaseNote({ releasedNow: false, entry: { endCause: "start_deadline" } as EntrySnapshot });
  const files = ["docs/AGENT_GUIDE.md", "skills/load-lock/SKILL.md", "plugins/hermes/skills/load-lock/SKILL.md", "plugins/hermes/policy.py", "plugins/hermes/tools.py"];
  for (const text of [POLICY_BRIEF, shortPolicy(), START_WORK, takenBack, ...files.map(read)]) {
    assert.match(flat(text), /attach_pid`? right after starting a background process/);
    assert.match(flat(text), /mark_started`? right before a command that blocks you/);
    assert.doesNotMatch(flat(text), /mark_started`? (right after|before the start deadline)/);
  }
});

const COPIES: [file: string, tool?: (name: string) => string][] = [
  ["docs/AGENT_GUIDE.md"],
  ["skills/load-lock/SKILL.md"],
  ["plugins/hermes/skills/load-lock/SKILL.md", hermesTool],
];

for (const [file, tool] of COPIES) {
  test(`policy: ${file} holds the shared rules`, () => {
    const text = flat(read(file));
    for (const [name, rule] of Object.entries(sharedRules(tool))) assert.ok(text.includes(rule), `${name}: ${rule}`);
  });
}

const INSTALLED: [harness: string, file: string][] = [
  ["claude-code", ".claude/CLAUDE.md"],
  ["codex", ".codex/AGENTS.md"],
  ["gemini-cli", ".gemini/GEMINI.md"],
  ["copilot-cli", ".copilot/copilot-instructions.md"],
  ["cline", ".cline/rules/load-lock.md"],
  ["roo-code", ".roo/rules/load-lock.md"],
  ["goose", ".config/goose/.goosehints"],
  ["cursor", ".cursor/rules/load-lock.mdc"],
];

for (const [harness, file] of INSTALLED) {
  test(`policy: the ${harness} installer writes the shared rules`, async (t) => {
    const home = tempDir("ll-policy-", t);
    const r = await runNode([cliMainPath, "install", "--harness", harness, "--project", home], { env: homeEnv(home) });
    assert.equal(r.code, 0, r.stderr);
    const text = readFileSync(join(home, file), "utf8");
    const inBash = harness === "claude-code" && process.platform !== "win32";
    for (const [name, rule] of Object.entries(sharedRules(undefined, inBash))) {
      assert.ok(text.includes(rule), `${name}: ${rule}`);
      assert.ok((inBash ? BASH_POLICY_BRIEF : POLICY_BRIEF).includes(rule), `the brief lacks ${name}`);
    }
    assert.ok(text.includes(AGENT_TOOLS.join(", ")));
  });
}

test("poolsBrief gives the figures of the pools and nothing of their holders (#77)", () => {
  const holders = [{ agentLabel: "label-text", reason: "reason-text" }, { reason: "other-text" }];
  const pools = [
    { pool: "heavy", capacity: 2, used: 2, holders, queue: [{}] },
    { pool: "my pool", capacity: 1, used: 0, holders: [], queue: [] },
  ];
  assert.equal(poolsBrief(pools), 'load-lock now: pool "heavy": 2/2 in use, 1 queued; another pool: 0/1 in use.');
});

test("poolsBrief does not call a pool in the auto mode full, unless its capacity decides (#195)", () => {
  const auto = { pool: "heavy", capacity: 1, used: 3, mode: "auto" as const, queue: [{}] };
  const brief = (more: object) => poolsBrief([{ ...auto, ...more }]);
  assert.equal(brief({}), 'load-lock now: pool "heavy": auto mode, 1 queued.');
  assert.equal(brief({ unmeasured: "why" }), 'load-lock now: pool "heavy": 3/1 in use, 1 queued.');
  assert.equal(brief({ capacity: 0 }), 'load-lock now: pool "heavy": 3/0 in use, 1 queued.');
});
