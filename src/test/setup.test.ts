/**
 * `load-lock setup` inventory (issue #58), run against a temp HOME / project /
 * state dir so real user config is never read or damaged. Fixtures are
 * planted with the real installers (`load-lock install --harness ...`) plus
 * hand-written plugin / ACE / foreign entries.
 */
import { type CleanupScope, cliMainPath, type CliResult, homeEnv, runNode, setEnv, tempDir } from "./testutil.js";
import { DESCRIPTORS } from "../cli/harnesses/index.js";
import { ctxOf } from "../cli/harnesses/types.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, symlinkSync, lstatSync, chmodSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { userInfo } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { createServer } from "node:net";

const HERE = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(HERE, "..", "..");

interface Sandbox {
  root: string;
  home: string;
  project: string;
  env: Record<string, string>;
}

function sandbox(scope?: CleanupScope): Sandbox {
  const root = tempDir("ll-setup-", scope);
  const home = join(root, "home");
  const project = join(root, "proj");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const env = homeEnv(home, {
    LOAD_LOCK_STATE_DIR: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    npm_config_cache: join(root, "npm-cache"),
  });
  return { root, home, project, env };
}

function runCli(sb: Sandbox, args: string[]): Promise<CliResult> {
  return runNode([cliMainPath, ...args], { env: sb.env, cwd: sb.project });
}

/** `setup --json` output: { inventory, plan }. */
async function setupOut(sb: Sandbox): Promise<any> {
  const r = await runCli(sb, ["setup", "--json", "--project", sb.project]);
  assert.equal(r.code, 0, `setup failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

async function setupJson(sb: Sandbox): Promise<any> {
  return (await setupOut(sb)).inventory;
}

async function install(sb: Sandbox, harness: string, ...extra: string[]): Promise<void> {
  const r = await runCli(sb, ["install", "--harness", harness, "--project", sb.project, ...extra]);
  assert.equal(r.code, 0, `install ${harness} failed: ${r.stderr}`);
}

/** Every file under dir with its bytes (to prove setup never writes). */
function snapshot(dir: string, out: Record<string, string> = {}): Record<string, string> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) snapshot(p, out);
    else out[p] = readFileSync(p, "utf8");
  }
  return out;
}

function harness(inv: any, name: string): any {
  const h = inv.harnesses.find((x: any) => x.harness === name);
  assert.ok(h, `harness ${name} missing from inventory`);
  return h;
}

function writeJsonFile(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

const ALL = ["claude-code", "opencode", "codex", "cursor", "gemini-cli", "copilot-cli", "cline", "roo-code", "goose", "omac"];

test("setup: bare HOME lists every supported harness as not installed and writes nothing", async (t) => {
  const sb = sandbox(t);
  const before = snapshot(sb.root);
  const inv = await setupJson(sb);
  assert.deepEqual(inv.harnesses.map((h: any) => h.harness), ALL);
  for (const h of inv.harnesses) {
    assert.equal(h.rung, "none", `${h.harness} rung`);
    assert.deepEqual(h.integrations, []);
    assert.deepEqual(h.findings, []);
  }
  assert.ok(inv.runtime.copies.some((c: any) => c.source === "cli" && c.path === repoRoot), "lists the running copy");
  const human = await runCli(sb, ["setup", "--project", sb.project]);
  assert.equal(human.code, 0);
  assert.match(human.stdout, /inventory \(read-only\)/);
  assert.match(human.stdout, /goose\s+not installed/);
  assert.deepEqual(snapshot(sb.root), before, "setup must not write anything");
});

test("setup: with an empty HOME, the home is the one of the user database (#160)", async (t) => {
  const sb = sandbox(t);
  await install(sb, "codex");
  await install(sb, "omac");
  const expected = await setupOut(sb);
  assert.equal(expected.inventory.home, sb.home);

  const userDatabase = join(sb.root, "user-database.mjs");
  writeFileSync(
    userDatabase,
    `import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
const real = os.userInfo();
os.userInfo = () => ({ ...real, homedir: ${JSON.stringify(sb.home)} });
syncBuiltinESMExports();
`,
  );
  const before = snapshot(sb.root);
  const r = await runNode(["--import", pathToFileURL(userDatabase).href, cliMainPath, "setup", "--json", "--project", sb.project], {
    env: { ...sb.env, HOME: "" },
    cwd: sb.project,
  });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), expected);
  assert.deepEqual(snapshot(sb.root), before, "a dry run");
});

test("the home of install, uninstall and setup, with an empty HOME, is never the current directory (#160)", (t) => {
  setEnv({ HOME: "" }, t);
  assert.equal(ctxOf({ project: "." }).home, userInfo().homedir);
  assert.equal(ctxOf({ project: ".", home: "/given" }).home, "/given");
});

test("setup: each installer's wiring is inventoried with its rung, owner and copy; setup stays read-only", async (t) => {
  const sb = sandbox(t);
  for (const h of ALL) await install(sb, h);
  const before = snapshot(sb.root);
  const { inventory: inv, plan } = await setupOut(sb);

  const expect: Record<string, { rung: string; kinds: string[] }> = {
    "claude-code": { rung: "loose", kinds: ["hooks", "mcp", "policy", "skill"] },
    opencode: { rung: "plugin", kinds: ["plugin"] },
    codex: { rung: "loose", kinds: ["hooks", "mcp", "policy"] },
    cursor: { rung: "loose", kinds: ["hooks", "mcp", "policy"] },
    "gemini-cli": { rung: "loose", kinds: ["mcp", "policy"] },
    "copilot-cli": { rung: "loose", kinds: ["mcp", "policy"] },
    cline: { rung: "loose", kinds: ["mcp", "policy"] },
    "roo-code": { rung: "loose", kinds: ["mcp", "policy"] },
    goose: { rung: "loose", kinds: ["mcp", "policy"] },
    omac: { rung: "loose", kinds: ["grants"] },
  };
  for (const [name, e] of Object.entries(expect)) {
    const h = harness(inv, name);
    assert.equal(h.rung, e.rung, `${name} rung`);
    assert.deepEqual([...new Set(h.integrations.map((i: any) => i.kind))].sort(), e.kinds, `${name} kinds`);
    for (const i of h.integrations) {
      assert.equal(i.owner, "installer", `${name} ${i.kind} owner`);
      if (i.copy !== undefined) {
        assert.equal(i.copy, repoRoot, `${name} ${i.kind} points at this copy`);
        assert.equal(i.stale, false);
      }
    }
    assert.deepEqual(h.findings, [], `${name}: a clean install has no findings`);
  }
  for (const h of ["claude-code", "codex", "cursor"] as const) {
    const { detail } = harness(inv, h).integrations.find((i: any) => i.kind === "hooks");
    assert.deepEqual(detail.split(", ").sort(), [...DESCRIPTORS[h].hooks!].sort(), h);
    assert.ok(!plan.steps.some((s: any) => s.harness === h), `${h}: nothing to converge after install`);
  }
  assert.deepEqual(snapshot(sb.root), before, "setup must not write anything");
});

test("setup: flags loose + plugin double install and MCP registered more than once (Claude Code)", async (t) => {
  const sb = sandbox(t);
  await install(sb, "claude-code");
  const settingsFile = join(sb.home, ".claude", "settings.json");
  const s = JSON.parse(readFileSync(settingsFile, "utf8"));
  s.enabledPlugins = { "load-lock-plugin@load-lock": true, "other@market": true };
  writeJsonFile(settingsFile, s);
  // an ACE-style project MCP patch (`servers` key, pinned npx)
  writeJsonFile(join(sb.project, ".mcp.json"), {
    servers: { "load-lock": { command: "npx", args: ["-y", "@aron98/load-lock@1.5.0", "mcp"] } },
  });

  const cc = harness(await setupJson(sb), "claude-code");
  assert.equal(cc.rung, "plugin");
  const plugin = cc.integrations.find((i: any) => i.kind === "plugin");
  assert.equal(plugin.detail, 'enabledPlugins["load-lock-plugin@load-lock"]');
  assert.equal(plugin.owner, "harness");
  assert.equal(plugin.enabled, true);
  const ace = cc.integrations.find((i: any) => i.kind === "mcp" && i.scope === "project");
  assert.equal(ace.owner, "other");
  assert.equal(ace.detail, "servers.load-lock");
  assert.ok(cc.findings.some((f: string) => f.startsWith("loose + plugin double install")), cc.findings.join("\n"));
  assert.ok(cc.findings.some((f: string) => f.startsWith("MCP registered 3 times")), cc.findings.join("\n"));

  // a disabled plugin does not count as the active rung
  s.enabledPlugins["load-lock-plugin@load-lock"] = false;
  writeJsonFile(settingsFile, s);
  const cc2 = harness(await setupJson(sb), "claude-code");
  assert.equal(cc2.rung, "loose");
  assert.ok(cc2.findings.some((f: string) => /installed but disabled/.test(f)));
});

test("setup: an omac grant on the whole state dir is flagged and planned for a re-install", async (t) => {
  const sb = sandbox(t);
  await install(sb, "omac");
  const clean = await setupOut(sb);
  assert.ok(!clean.plan.steps.some((s: any) => s.harness === "omac"), "nothing to converge after install");

  const file = join(sb.home, ".config", "omac", "sandbox-profiles", "default.json");
  const p = JSON.parse(readFileSync(file, "utf8"));
  const granted: string = p.filesystem.allow_unix_dir[0];
  p.filesystem.allow_unix_dir = p.filesystem.allow_unix_dir.map((d: string) => dirname(d));
  writeJsonFile(file, p);
  const wide = await setupOut(sb);
  assert.ok(harness(wide.inventory, "omac").findings.some((f: string) => f.includes("whole state dir")));
  assert.deepEqual(wide.plan.steps.filter((s: any) => s.harness === "omac").map((s: any) => s.action), ["install"]);

  const apply = async (): Promise<string> => {
    writeJsonFile(file, p);
    const r = await runCli(sb, ["setup", "--yes", "--project", sb.project]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).filesystem.allow_unix_dir, [granted]);
    return r.stdout;
  };
  assert.match(await apply(), /run `load-lock service restart` on the host/, "no daemon serves the sandbox socket");
  mkdirSync(granted, { recursive: true });
  const server = createServer().listen(join(granted, "daemon.sock"));
  try {
    await once(server, "listening");
    assert.doesNotMatch(await apply(), /service restart/, "one serves it");
  } finally {
    server.close();
  }
});

test("setup: hooks from a second (missing) copy are flagged as stale duplicates", async (t) => {
  const sb = sandbox(t);
  await install(sb, "codex");
  const hooksFile = join(sb.home, ".codex", "hooks.json");
  const h = JSON.parse(readFileSync(hooksFile, "utf8"));
  const gone = join(sb.root, "gone", "node_modules", "@aron98", "load-lock", "dist", "cli", "main.js");
  h.hooks.Stop.push({ hooks: [{ type: "command", command: `/usr/bin/node ${JSON.stringify(gone)} hook codex stop` }] });
  writeJsonFile(hooksFile, h);

  const cx = harness(await setupJson(sb), "codex");
  const hooks = cx.integrations.filter((i: any) => i.kind === "hooks");
  assert.equal(hooks.length, 2, "one hooks line per copy");
  const staleOne = hooks.find((i: any) => i.stale);
  assert.equal(staleOne.copy, resolve(gone, "..", "..", ".."));
  assert.equal(staleOne.owner, "installer");
  assert.ok(cx.findings.some((f: string) => f.startsWith("hooks from 2 different sources")), cx.findings.join("\n"));
  assert.ok(cx.findings.some((f: string) => f.startsWith("stale hooks entry")), cx.findings.join("\n"));
});

test("setup: OpenCode plugin listed twice plus an MCP entry; ACE skill and skills-dir plugin are attributed", async (t) => {
  const sb = sandbox(t);
  await install(sb, "opencode");
  const cfgFile = join(sb.home, ".config", "opencode", "opencode.json");
  const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
  cfg.plugin = ["@aron98/load-lock@1.5.0"];
  cfg.mcp = { "load-lock": { type: "local", command: ["npx", "-y", "@aron98/load-lock@1.5.0", "mcp"] }, other: { type: "local", command: ["x"] } };
  writeJsonFile(cfgFile, cfg);

  // ACE-installed skill and Claude plugin (each with an .ace.json stamp)
  const skills = join(sb.home, ".claude", "skills");
  mkdirSync(join(skills, "load-lock"), { recursive: true });
  writeFileSync(join(skills, "load-lock", "SKILL.md"), "---\nname: load-lock\ndescription: x\n---\n# load-lock\n");
  writeFileSync(join(skills, "load-lock", ".ace.json"), "{}\n");
  writeJsonFile(join(skills, "load-lock-plugin", ".claude-plugin", "plugin.json"), { name: "load-lock-plugin" });
  writeFileSync(join(skills, "load-lock-plugin", ".ace.json"), "{}\n");

  const inv = await setupJson(sb);
  const oc = harness(inv, "opencode");
  assert.equal(oc.rung, "plugin");
  assert.equal(oc.integrations.filter((i: any) => i.kind === "plugin").length, 2);
  assert.equal(oc.integrations.filter((i: any) => i.kind === "mcp").length, 1, "only the load-lock MCP entry");
  assert.ok(oc.findings.some((f: string) => f.startsWith("plugin registered 2 times")), oc.findings.join("\n"));
  assert.ok(oc.findings.some((f: string) => f.startsWith("MCP registered 2 times")), oc.findings.join("\n"));

  const cc = harness(inv, "claude-code");
  assert.equal(cc.rung, "skill", "an ACE skills-dir plugin is not counted as an active plugin (unverified, #63)");
  assert.equal(cc.integrations.find((i: any) => i.kind === "skill").owner, "ace");
  assert.equal(cc.integrations.find((i: any) => i.kind === "plugin").owner, "ace");
  assert.ok(cc.findings.some((f: string) => /ACE skills-dir plugin/.test(f)));
});

// ------------------------------------------------------------ converge (#59)

async function setupYes(sb: Sandbox): Promise<any> {
  const r = await runCli(sb, ["setup", "--yes", "--json", "--project", sb.project]);
  assert.equal(r.code, 0, `setup --yes failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

async function uninstall(sb: Sandbox, h: string): Promise<void> {
  const r = await runCli(sb, ["uninstall", "--harness", h, "--project", sb.project]);
  assert.equal(r.code, 0, `uninstall ${h} failed: ${r.stderr}`);
}

const steps = (out: any, h: string) => out.plan.steps.filter((s: any) => s.harness === h).map((s: any) => s.action);

test("setup converge: dry run is the default and writes nothing", async (t) => {
  const sb = sandbox(t);
  await install(sb, "codex");
  const hooksFile = join(sb.home, ".codex", "hooks.json");
  const h = JSON.parse(readFileSync(hooksFile, "utf8"));
  h.hooks.Stop.push({ hooks: [{ type: "command", command: `/usr/bin/node ${JSON.stringify(join(sb.root, "gone", "dist", "cli", "main.js"))} hook codex stop` }] });
  writeJsonFile(hooksFile, h);
  const before = snapshot(sb.root);

  const r = await runCli(sb, ["setup", "--project", sb.project]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /plan \(dry run, re-run with --yes to apply\)/);
  assert.match(r.stdout, /codex\s+install\s+load-lock install --harness codex/);
  const j = await setupOut(sb);
  assert.deepEqual(steps(j, "codex"), ["install"]);
  assert.deepEqual(snapshot(sb.root), before, "a dry run must not write anything");
});

test("setup converge: Claude Code plugin + loose install -> loose removed (skill kept); install/uninstall reverse it", async (t) => {
  const sb = sandbox(t);
  const claudeDir = join(sb.home, ".claude");
  // the user's own config, including the plugin they enabled with /plugin
  writeJsonFile(join(sb.home, ".claude.json"), { mcpServers: { fetch: { type: "stdio", command: "uvx", args: ["mcp-server-fetch"] } } });
  writeJsonFile(join(claudeDir, "settings.json"), {
    theme: "dark",
    enabledPlugins: { "load-lock-plugin@load-lock": true },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/user-stop" }] }] },
  });
  writeFileSync(join(claudeDir, "CLAUDE.md"), "# My rules\n");
  // an ACE MCP patch the user merged into the project
  writeJsonFile(join(sb.project, ".mcp.json"), { servers: { "load-lock": { command: "npx", args: ["-y", "@aron98/load-lock@1.5.0", "mcp"] } } });
  const original = snapshot(sb.root);

  // with the plugin enabled, only --legacy writes the loose wiring (#62)
  await install(sb, "claude-code", "--legacy");
  const out = await setupYes(sb);
  assert.deepEqual(steps(out, "claude-code"), ["remove-loose", "manual"]);
  assert.match(out.plan.steps.find((s: any) => s.action === "manual").detail, /servers\.load-lock/);

  const cc = harness(out.inventory, "claude-code");
  assert.equal(cc.rung, "plugin");
  assert.deepEqual(
    cc.integrations.map((i: any) => `${i.kind}:${i.owner}`).sort(),
    ["mcp:other", "plugin:harness", "skill:installer"],
    "only the plugin, the skill and the foreign project entry remain",
  );
  assert.ok(!cc.findings.some((f: string) => f.startsWith("loose + plugin")));
  const s = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
  assert.deepEqual(s.enabledPlugins, { "load-lock-plugin@load-lock": true }, "harness-owned plugin state untouched");
  assert.equal(readFileSync(join(sb.project, ".mcp.json"), "utf8"), original[join(sb.project, ".mcp.json")], "foreign entry untouched");

  // idempotent: a second run has only the manual step left
  assert.deepEqual(steps(await setupYes(sb), "claude-code"), ["manual"]);

  // reversible: install --legacy brings the loose wiring back ...
  await install(sb, "claude-code", "--legacy");
  assert.equal(harness(await setupJson(sb), "claude-code").integrations.filter((i: any) => i.owner === "installer").length, 4);
  // ... and uninstall restores the user's original bytes
  await uninstall(sb, "claude-code");
  assert.deepEqual(snapshot(sb.root), original);
});

test("setup converge: loose hooks that lack one install writes are completed, the user's own kept", async (t) => {
  const sb = sandbox(t);
  for (const [h, file, event] of [
    ["claude-code", join(sb.home, ".claude", "settings.json"), "SessionEnd"],
    ["codex", join(sb.home, ".codex", "hooks.json"), "SubagentStart"],
  ] as const) {
    await install(sb, h);
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    const own = { hooks: [{ type: "command", command: "/usr/local/bin/mine" }] };
    const installed = cfg.hooks[event];
    cfg.hooks[event] = [own];
    writeJsonFile(file, cfg);
    assert.deepEqual(steps(await setupYes(sb), h), ["install"]);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).hooks[event], [own, ...installed]);
    assert.deepEqual(steps(await setupOut(sb), h), [], `${h}: complete`);
  }
});

test("setup --yes says what became of each step, and doctor which hooks are missing (#37)", async (t) => {
  const sb = sandbox(t);
  for (const h of ["codex", "claude-code"]) await install(sb, h);
  const doctor = async () => {
    const r = await runCli({ ...sb, env: { ...sb.env, LOAD_LOCK_NO_SPAWN: "1" } }, ["doctor", "--json"]);
    const { hooks, warnings } = JSON.parse(r.stdout);
    return [Object.fromEntries(hooks.map((w: any) => [w.harness, [w.state, w.missing]])), warnings.filter((w: string) => w.includes("hooks missing")).length];
  };
  assert.deepEqual(await doctor(), [{ "claude-code": ["wired", []], codex: ["wired", []] }, 0]);

  const hooksFile = join(sb.home, ".codex", "hooks.json");
  const { Stop, ...others } = JSON.parse(readFileSync(hooksFile, "utf8")).hooks;
  assert.ok(Stop);
  writeJsonFile(hooksFile, { hooks: others });
  writeJsonFile(join(sb.project, ".mcp.json"), { mcpServers: { "load-lock": { command: "npx", args: ["-y", "@aron98/load-lock", "mcp"] } } });
  assert.deepEqual(await doctor(), [{ "claude-code": ["wired", []], codex: ["incomplete", ["Stop:stop"]] }, 1]);

  const yes = () => runCli(sb, ["setup", "--yes", "--project", sb.project]);
  const first = (await yes()).stdout;
  assert.match(first, /\nplan:\n/);
  assert.match(first, /^ {2}applied +codex +install /m);
  assert.match(first, /^ {2}left to you +claude-code +manual /m);
  assert.match(first, /\ndone:\n {2}- codex: /);
  assert.doesNotMatch((await yes()).stdout, /done:/, "only the manual step is left");
});

test("setup converge: from the home directory, whose settings are read twice, complete hooks are left and others converge", async (t) => {
  const sb = sandbox(t);
  const home = { ...sb, project: sb.home };
  await install(home, "claude-code");
  const installs = (out: any) => steps(out, "claude-code").filter((action: string) => action === "install");
  const file = join(sb.home, ".claude", "settings.json");
  const complete = readFileSync(file, "utf8");
  assert.deepEqual(installs(await setupOut(home)), []);

  const { SessionEnd, ...lacking } = JSON.parse(complete).hooks;
  const { PreToolUse, ...olderInstall } = JSON.parse(complete).hooks;
  assert.equal(PreToolUse.length, 1);
  for (const hooks of [lacking, { ...lacking, SessionEnd: [...SessionEnd, ...SessionEnd] }, olderInstall]) {
    writeJsonFile(file, { ...JSON.parse(complete), hooks });
    assert.deepEqual(installs(await setupYes(home)), ["install"]);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), JSON.parse(complete));
    assert.deepEqual(installs(await setupOut(home)), []);
  }
});

test("setup converge: remove-loose keeps text around the CLAUDE.md section, and leaves one without its end marker", async (t) => {
  const sb = sandbox(t);
  const claudeMd = join(sb.home, ".claude", "CLAUDE.md");
  writeJsonFile(join(sb.home, ".claude", "settings.json"), { enabledPlugins: { "load-lock-plugin@load-lock": true } });
  writeFileSync(claudeMd, "# My rules\n");
  await install(sb, "claude-code", "--legacy");
  const installed = readFileSync(claudeMd, "utf8");

  const unterminated = installed.replace("<!-- load-lock:end -->\n", "") + "\n# Added later\n";
  writeFileSync(claudeMd, unterminated);
  let out = await setupYes(sb);
  assert.ok(out.applied.some((a: string) => /left the load-lock section in .*file unchanged.* line 3 has no end marker/.test(a)), out.applied.join("\n"));
  assert.equal(readFileSync(claudeMd, "utf8"), unterminated);

  writeFileSync(claudeMd, installed + "\n# Added later\n");
  out = await setupYes(sb);
  assert.ok(out.applied.some((a: string) => a.includes("removed the load-lock section")), out.applied.join("\n"));
  assert.equal(readFileSync(claudeMd, "utf8"), "# My rules\n\n# Added later\n");
});

test("setup converge: codex with a second copy's hooks and a stale MCP block -> one current set; uninstall restores", async (t) => {
  const sb = sandbox(t);
  const codexDir = join(sb.home, ".codex");
  writeJsonFile(join(codexDir, "hooks.json"), { hooks: { Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/user-stop" }] }] } });
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "config.toml"), 'model = "o3"\n');
  writeFileSync(join(codexDir, "AGENTS.md"), "# Mine\n");
  const original = snapshot(sb.root);

  await install(sb, "codex");
  const gone = join(sb.root, "gone", "node_modules", "@aron98", "load-lock");
  const hooksFile = join(codexDir, "hooks.json");
  const h = JSON.parse(readFileSync(hooksFile, "utf8"));
  h.hooks.Stop.push({ hooks: [{ type: "command", command: `/usr/bin/node ${JSON.stringify(join(gone, "dist", "cli", "main.js"))} hook codex stop` }] });
  writeJsonFile(hooksFile, h);
  const toml = join(codexDir, "config.toml");
  const mcpMain = join(repoRoot, "dist", "mcp", "main.js");
  writeFileSync(toml, readFileSync(toml, "utf8").replace(JSON.stringify(mcpMain), JSON.stringify(join(gone, "dist", "mcp", "main.js"))));
  assert.ok(harness(await setupJson(sb), "codex").findings.length >= 2, "messy state is flagged");

  const out = await setupYes(sb);
  assert.deepEqual(steps(out, "codex"), ["install"]);
  const cx = harness(out.inventory, "codex");
  assert.deepEqual(cx.findings, [], cx.findings.join("\n"));
  for (const i of cx.integrations.filter((x: any) => x.copy)) assert.equal(i.copy, repoRoot);
  assert.equal(cx.integrations.filter((i: any) => i.kind === "hooks").length, 1);
  assert.equal(readFileSync(toml, "utf8").split("[mcp_servers.load-lock]").length, 2, "exactly one MCP block");

  await uninstall(sb, "codex");
  assert.deepEqual(snapshot(sb.root), original);
});

test("setup converge: MCP-only cline is upgraded to the installer's wiring; the foreign entry is left for the user", async (t) => {
  const sb = sandbox(t);
  const file = join(sb.home, ".cline", "data", "settings", "cline_mcp_settings.json");
  writeJsonFile(file, {
    mcpServers: {
      ll: { command: "npx", args: ["-y", "@aron98/load-lock@1.5.0", "mcp"] },
      fetch: { command: "uvx", args: ["mcp-server-fetch"] },
    },
  });
  const original = snapshot(sb.root);
  assert.equal(harness(await setupJson(sb), "cline").rung, "mcp");

  const out = await setupYes(sb);
  assert.deepEqual(steps(out, "cline"), ["install", "manual"]);
  assert.match(out.plan.steps.find((s: any) => s.action === "manual").detail, /remove mcpServers\.ll/);
  const cl = harness(out.inventory, "cline");
  assert.equal(cl.rung, "loose");
  assert.ok(cl.integrations.some((i: any) => i.detail === "mcpServers.ll"), "foreign entry untouched");

  await uninstall(sb, "cline");
  assert.deepEqual(snapshot(sb.root), original);
});

test("setup converge: never overwrites a foreign entry in the installer's slot, an ACE skill, or from a cache copy", async (t) => {
  const sb = sandbox(t);
  writeJsonFile(join(sb.home, ".gemini", "settings.json"), {
    mcpServers: { "load-lock": { command: "npx", args: ["-y", "@aron98/load-lock@1.5.0", "mcp"] } },
  });
  const skill = join(sb.home, ".claude", "skills", "load-lock");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: load-lock\ndescription: x\n---\n");
  writeFileSync(join(skill, ".ace.json"), "{}\n");
  const before = snapshot(sb.root);

  const out = await setupYes(sb);
  assert.deepEqual(steps(out, "gemini-cli"), ["manual"]);
  assert.deepEqual(steps(out, "claude-code"), ["manual"]);
  assert.deepEqual(out.applied, []);
  assert.deepEqual(snapshot(sb.root), before);

  // a copy running from the npx cache never wires harnesses to itself
  const { inventory, planConverge } = await import("../cli/setup.js");
  writeJsonFile(join(sb.home, ".copilot", "mcp-config.json"), { mcpServers: { x: { command: "npx", args: ["@aron98/load-lock", "mcp"] } } });
  const inv = inventory({ project: sb.project, home: sb.home, env: sb.env });
  const plan = planConverge(inv, { selfCopy: "/c/_npx/abc/node_modules/@aron98/load-lock", selfEphemeral: true });
  const cp = plan.steps.filter((s) => s.harness === "copilot-cli");
  assert.deepEqual(cp.map((s) => s.action), ["manual"]);
  assert.match(cp[0].detail, /cache copy/);
});

test("setup: OpenCode path / exact-pin entries are the installer's; a stale path entry is converged to this copy (#110)", async (t) => {
  const sb = sandbox(t);
  const cfgFile = join(sb.home, ".config", "opencode", "opencode.json");
  const version = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).version;

  await install(sb, "opencode");
  let oc = harness(await setupJson(sb), "opencode");
  assert.equal(oc.rung, "plugin");
  assert.deepEqual(
    oc.integrations.map((i: any) => [i.detail, i.owner, i.copy, i.version, i.stale]),
    [[`plugins: local copy ${repoRoot}`, "installer", repoRoot, version, false]],
  );
  assert.deepEqual(oc.findings, []);

  await install(sb, "opencode", "--pin", "version");
  oc = harness(await setupJson(sb), "opencode");
  assert.deepEqual(oc.integrations.map((i: any) => [i.detail, i.owner, i.version]), [[`plugins: "@aron98/load-lock@${version}"`, "installer", version]]);

  // a removed global install's path: stale, flagged, and converged by setup --yes
  const gone = join(sb.root, "gone", "lib", "node_modules", "@aron98", "load-lock");
  writeJsonFile(cfgFile, { plugins: ["other", gone] });
  const out = await setupOut(sb);
  oc = harness(out.inventory, "opencode");
  assert.equal(oc.integrations[0].stale, true);
  assert.ok(oc.findings.some((f: string) => f.startsWith("stale plugin entry")), oc.findings.join("\n"));
  assert.deepEqual(steps(out, "opencode"), ["install"]);
  await setupYes(sb);
  assert.deepEqual(JSON.parse(readFileSync(cfgFile, "utf8")).plugins, ["other", repoRoot]);

  await uninstall(sb, "opencode");
  assert.deepEqual(JSON.parse(readFileSync(cfgFile, "utf8")).plugins, ["other"]);
});

test("setup --yes: an unparseable config is refused and named; the other harnesses are converged (#2)", async (t) => {
  const sb = sandbox(t);
  for (const h of ["claude-code", "gemini-cli", "cline", "opencode"]) await install(sb, h);
  const claudeJson = join(sb.home, ".claude.json");
  const openCode = join(sb.home, ".config", "opencode", "opencode.json");
  for (const f of [claudeJson, openCode]) writeFileSync(f, readFileSync(f, "utf8").replace("{", "{ // mine"));
  rmSync(join(sb.home, ".gemini", "GEMINI.md"));
  rmSync(join(sb.home, ".cline", "rules", "load-lock.md"));
  const settings = join(sb.home, ".claude", "settings.json");
  const untouched = [claudeJson, openCode, settings].map((f) => [f, readFileSync(f, "utf8")]);

  const dry = await setupOut(sb);
  for (const [h, f] of [["claude-code", claudeJson], ["opencode", openCode]]) {
    assert.ok(harness(dry.inventory, h).findings.some((x: string) => x.includes(f) && /not valid JSON/.test(x)), `${h}: finding`);
    assert.match(dry.plan.steps.find((s: any) => s.harness === h).detail, /refused until fixed/);
  }

  const r = await runCli(sb, ["setup", "--yes", "--json", "--project", sb.project]);
  assert.notEqual(r.code, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.failed.length, 2, out.failed.join("\n"));
  assert.ok(out.failed.some((x: string) => x.startsWith("claude-code: ") && x.includes(claudeJson)));
  assert.ok(out.failed.some((x: string) => x.startsWith("opencode: ") && x.includes(openCode)));
  for (const [f, text] of untouched) assert.equal(readFileSync(f, "utf8"), text, `${f} untouched`);
  for (const h of ["gemini-cli", "cline"]) {
    assert.ok(harness(out.inventory, h).integrations.some((i: any) => i.kind === "policy"), `${h} converged`);
  }

  const human = await runCli(sb, ["setup", "--yes", "--project", sb.project]);
  assert.notEqual(human.code, 0);
  assert.match(human.stdout, /failed:\n  - .*claude-code: /);
});

test("setup --yes: a refusal comes before a harness's old hooks are removed (#2)", async (t) => {
  const sb = sandbox(t);
  await install(sb, "claude-code");
  const settings = join(sb.home, ".claude", "settings.json");
  const before = readFileSync(settings, "utf8");
  writeFileSync(join(sb.home, ".claude.json"), "{ // mine\n}\n");
  assert.match((await setupOut(sb)).plan.steps.find((s: any) => s.harness === "claude-code").detail, /refused until fixed: .*\.claude\.json/);
  const r = await runCli(sb, ["setup", "--yes", "--project", sb.project]);
  assert.notEqual(r.code, 0);
  assert.equal(readFileSync(settings, "utf8"), before);
});

test("setup --yes: with the plugin active, a .claude.json it cannot clean is refused, not skipped (#2)", async (t) => {
  const sb = sandbox(t);
  await install(sb, "claude-code");
  const settings = join(sb.home, ".claude", "settings.json");
  writeJsonFile(settings, { ...JSON.parse(readFileSync(settings, "utf8")), enabledPlugins: { "load-lock-plugin@load-lock": true } });
  const claudeJson = join(sb.home, ".claude.json");
  writeFileSync(claudeJson, readFileSync(claudeJson, "utf8") + "x");
  const before = snapshot(sb.home);
  const r = await runCli(sb, ["setup", "--yes", "--project", sb.project]);
  assert.notEqual(r.code, 0);
  assert.ok(r.stdout.includes("failed:") && r.stdout.includes(".claude.json"), r.stdout);
  assert.deepEqual(snapshot(sb.home), before);
});

test("setup --yes: a broken config of a harness load-lock is not wired to is a finding, not a failure (#2)", async (t) => {
  const sb = sandbox(t);
  const file = join(sb.home, ".config", "opencode", "opencode.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{ // mine\n  "theme": "x" }\n');
  const r = await runCli(sb, ["setup", "--yes", "--project", sb.project]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /! .*opencode\.json is not valid JSON/);
  assert.equal(readFileSync(file, "utf8"), '{ // mine\n  "theme": "x" }\n');
});

test("setup --yes: re-installing hooks keeps a symlinked settings.json (#2)", async (t) => {
  const sb = sandbox(t);
  await install(sb, "claude-code");
  const settings = join(sb.home, ".claude", "settings.json");
  const real = join(sb.root, "settings.json");
  writeFileSync(real, readFileSync(settings, "utf8"));
  rmSync(settings);
  symlinkSync(real, settings);
  rmSync(join(sb.home, ".claude", "CLAUDE.md"));
  assert.deepEqual(steps(await setupYes(sb), "claude-code"), ["install"]);
  assert.ok(lstatSync(settings).isSymbolicLink());
  assert.match(readFileSync(real, "utf8"), /hook claude-code stop/);
});

test("a config that cannot be read at all may hold our entries: plugin cleanup refuses (#2)", { skip: process.getuid?.() === 0 }, async (t) => {
  const sb = sandbox(t);
  await install(sb, "claude-code");
  const settings = join(sb.home, ".claude", "settings.json");
  writeJsonFile(settings, { ...JSON.parse(readFileSync(settings, "utf8")), enabledPlugins: { "load-lock-plugin@load-lock": true } });
  const before = readFileSync(settings, "utf8");
  const claudeJson = join(sb.home, ".claude.json");
  chmodSync(claudeJson, 0o000);
  const r = await runCli(sb, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 65, r.stdout + r.stderr);
  assert.ok(r.stderr.includes(claudeJson));
  assert.equal(readFileSync(settings, "utf8"), before);
});

test("setup --yes: a project path naming load-lock in a broken .claude.json is no wiring (#2)", async (t) => {
  const sb = sandbox(t);
  writeFileSync(join(sb.home, ".claude.json"), '{ "projects": { "/home/u/load-lock": {} }, }\n');
  const r = await runCli(sb, ["setup", "--yes", "--project", sb.project]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /! .*\.claude\.json is not valid JSON/);
});

test("setup: a config.toml or config.yaml install would refuse is a finding (#2)", async (t) => {
  const sb = sandbox(t);
  for (const [h, rel] of [["codex", ".codex/config.toml"], ["goose", ".config/goose/config.yaml"]]) {
    const file = join(sb.home, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from([0x23, 0xff, 0x0a]));
    const { findings } = harness(await setupJson(sb), h);
    assert.ok(findings.some((x: string) => x.includes(`${file} is not valid UTF-8`)), findings.join("\n"));
  }
});

test("setup: a goose block without its end marker is a finding, and --yes refuses it, the wiring being complete (#46)", async (t) => {
  const sb = sandbox(t);
  await install(sb, "goose");
  const file = join(sb.home, ".config", "goose", "config.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace("  # load-lock:end\n", "  developer:\n    enabled: true\n"));
  const before = snapshot(sb.root);
  const says = `${file} has a damaged load-lock block`;
  const { findings } = harness(await setupJson(sb), "goose");
  assert.ok(findings.some((x: string) => x.includes(says) && x.includes("line 2") && x.endsWith(": load-lock does not edit it")), findings.join("\n"));
  const r = await runCli(sb, ["setup", "--yes", "--project", sb.project]);
  assert.equal(r.code, 65, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(says), r.stdout);
  assert.deepEqual(snapshot(sb.root), before);
});

test("setup --yes: a read-only file it has to clean stops the harness before its hooks are removed (#2)", { skip: process.getuid?.() === 0 }, async (t) => {
  const sb = sandbox(t);
  await install(sb, "codex");
  await install(sb, "claude-code");
  const gone = join(sb.root, "gone", "dist");
  const toStale = (text: string) => text.replaceAll(join(repoRoot, "dist"), gone);
  const toml = join(sb.home, ".codex", "config.toml");
  writeFileSync(toml, toStale(readFileSync(toml, "utf8")));
  const settings = join(sb.home, ".claude", "settings.json");
  const project = join(sb.project, ".claude", "settings.json");
  writeJsonFile(project, { mine: 1, ...JSON.parse(toStale(readFileSync(settings, "utf8"))) });
  for (const f of [toml, project]) chmodSync(f, 0o444);
  const before = snapshot(sb.root);
  const r = await runCli(sb, ["setup", "--yes", "--json", "--project", sb.project]);
  assert.equal(r.code, 65, r.stdout + r.stderr);
  const { failed } = JSON.parse(r.stdout);
  for (const f of [toml, project]) assert.ok(failed.some((x: string) => x.includes(`${f} is read-only`)), failed.join("\n"));
  assert.deepEqual(snapshot(sb.root), before);
});

test("setup --yes: the hooks that an install of Codex lacks are added, the others kept (#225)", async (t) => {
  const sb = sandbox(t);
  await install(sb, "codex");
  const hooksFile = join(sb.home, ".codex", "hooks.json");
  const installed = JSON.parse(readFileSync(hooksFile, "utf8"));
  const { PreToolUse, ...others } = installed.hooks;
  assert.equal(PreToolUse.length, 1);
  const mine = { matcher: "^Bash$", hooks: [{ type: "command", command: "/usr/local/bin/guard" }] };
  writeJsonFile(hooksFile, { hooks: { ...others, PreToolUse: [mine] } });
  const r = await runCli(sb, ["setup", "--yes"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(hooksFile, "utf8")).hooks, { ...others, PreToolUse: [mine, ...PreToolUse] });
});

test("doctor warns of hooks that run a removed copy, or that a broken config hides (#37)", async (t) => {
  const sb = sandbox(t);
  await install(sb, "codex");
  const hooksFile = join(sb.home, ".codex", "hooks.json");
  const installed = readFileSync(hooksFile, "utf8");
  const gone = join(sb.root, "gone");
  const stale = installed.replaceAll(join(repoRoot, "dist"), join(gone, "dist"));
  const part = (text: string, ...events: string[]) => Object.fromEntries(Object.entries(JSON.parse(text).hooks).filter(([event]) => events.includes(event)));
  const MISSING = /^codex: hooks missing: Stop:stop; `load-lock setup` says how/;
  const GONE = new RegExp(`^codex: hooks run a missing copy: ${gone};`);
  for (const [name, text, state, expected] of [
    ["as installed", installed, "wired", []],
    ["all removed copies", stale, "incomplete", [GONE]],
    ["one removed copy", JSON.stringify({ hooks: { ...part(installed, "SessionStart", "SubagentStart", "PreToolUse"), ...part(stale, "Stop") } }), "incomplete", [GONE]],
    ["a removed copy and a missing hook", JSON.stringify({ hooks: part(stale, "SessionStart", "SubagentStart", "PreToolUse") }), "incomplete", [GONE, MISSING]],
    ["a missing hook", JSON.stringify({ hooks: part(installed, "SessionStart", "SubagentStart", "PreToolUse") }), "incomplete", [MISSING]],
    ["none", "{}", "none", []],
    ["not valid JSON", installed + ",", "unknown", [/^codex: .*hooks\.json is not valid JSON .*: load-lock can neither read nor edit it$/]],
  ] as [string, string, string, RegExp[]][]) {
    writeFileSync(hooksFile, text);
    const r = await runCli({ ...sb, env: { ...sb.env, LOAD_LOCK_NO_SPAWN: "1" } }, ["doctor", "--json"]);
    const report = JSON.parse(r.stdout);
    const warnings = report.warnings.filter((w: string) => w.startsWith("codex:"));
    assert.deepEqual([report.hooks.map((w: any) => w.state), warnings.length], [[state], expected.length], `${name}: ${warnings.join("\n")}`);
    expected.forEach((re, i) => assert.match(warnings[i], re, name));
  }
});
