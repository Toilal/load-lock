/**
 * Round-trip tests for `load-lock install/uninstall --harness ...`, run
 * against a temp HOME (and temp XDG_CONFIG_HOME / CLINE_MCP_SETTINGS_PATH)
 * so real user config is never read or damaged.
 */
import { type CleanupScope, cliMainPath, type CliResult, homeEnv, runNode, startDaemon, tempDir } from "./testutil.js";
import { connectMcp } from "./surfaces.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, existsSync, cpSync, symlinkSync, lstatSync, realpathSync, chmodSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mdSection, readJsonConfig, removeMdSection, writeFileAtomic } from "../cli/md-section.js";
import { hookCommand } from "../cli/harnesses/entries.js";
import { openCodeEntry } from "../cli/harnesses/opencode.js";
import { hookLine, inPrunableCache, type Package, shellQuote, stableNodePath } from "../cli/harnesses/package.js";
import { opencodeCacheDir, opencodeCacheRoot } from "../shared/pkginfo.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const mcpMain = resolve(HERE, "..", "mcp", "main.js");
/** The node binary the installer writes (a stable symlink when there is one). */
const NODE = stableNodePath();
const MARKER_BEGIN = "<!-- load-lock:begin -->";
const MARKER_END = "<!-- load-lock:end -->";

/** Run the compiled CLI in a child process with HOME overridden. */
function runCli(home: string, args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  return runNode([cliMainPath, ...args], { env: homeEnv(home, extraEnv) });
}

function tempHome(scope?: CleanupScope): string {
  return tempDir("ll-install-home-", scope);
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test("gemini-cli: install/uninstall round-trip on a populated HOME", async (t) => {
  const home = tempHome(t);
  const geminiDir = join(home, ".gemini");
  mkdirSync(geminiDir, { recursive: true });
  // pre-existing user config that must survive untouched
  writeFileSync(
    join(geminiDir, "settings.json"),
    JSON.stringify({ theme: "auto", mcpServers: { fetch: { command: "uvx", args: ["mcp-server-fetch"] } } }, null, 2) + "\n",
  );
  writeFileSync(join(geminiDir, "GEMINI.md"), "# My rules\n\nBe terse.\n");

  const settingsFile = join(geminiDir, "settings.json");
  const geminiMd = join(geminiDir, "GEMINI.md");

  // -- install
  let r = await runCli(home, ["install", "--harness", "gemini-cli"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  // honest tier statement in the installer output
  assert.match(r.stdout, /MCP fallback/i, "installer output must state the MCP-fallback tier");
  assert.match(r.stdout, /no idle wakeup/i, "installer output must not claim wakeup support");

  const s = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.equal(s.theme, "auto", "unrelated user settings must be preserved");
  assert.deepEqual(s.mcpServers.fetch, { command: "uvx", args: ["mcp-server-fetch"] }, "unrelated MCP server must be preserved");
  assert.deepEqual(s.mcpServers["load-lock"], { command: NODE, args: [mcpMain] }, "load-lock stdio server with absolute paths");

  const md = readFileSync(geminiMd, "utf8");
  assert.ok(md.includes("# My rules"), "existing GEMINI.md content must be preserved");
  assert.equal(count(md, MARKER_BEGIN), 1, "exactly one marked section");
  assert.equal(count(md, MARKER_END), 1, "exactly one section end marker");
  assert.ok(md.includes("wait_ms"), "section teaches the bounded wait");

  // -- idempotent re-install: no duplicate sections, no config damage
  r = await runCli(home, ["install", "--harness", "gemini-cli"]);
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  assert.equal(count(readFileSync(geminiMd, "utf8"), MARKER_BEGIN), 1, "re-install must not duplicate the section");
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, "utf8")).mcpServers["load-lock"], {
    command: NODE,
    args: [mcpMain],
  });

  // -- uninstall mirrors install exactly
  r = await runCli(home, ["uninstall", "--harness", "gemini-cli"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);

  const s2 = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.equal(s2.theme, "auto", "unrelated user settings must survive uninstall");
  assert.ok(!("load-lock" in s2.mcpServers), "our MCP server key removed");
  assert.deepEqual(s2.mcpServers.fetch, { command: "uvx", args: ["mcp-server-fetch"] }, "other MCP servers untouched");

  const md2 = readFileSync(geminiMd, "utf8");
  assert.ok(!md2.includes(MARKER_BEGIN), "marked section removed");
  assert.ok(md2.includes("# My rules"), "user markdown untouched");
  assert.ok(!existsSync(join(geminiDir, "skills")), "no stray files");
});

test("gemini-cli: install on a bare HOME creates both files; uninstall cleans them", async (t) => {
  const home = tempHome(t);
  const geminiDir = join(home, ".gemini");
  const settingsFile = join(geminiDir, "settings.json");
  const geminiMd = join(geminiDir, "GEMINI.md");

  let r = await runCli(home, ["install", "--harness", "gemini-cli"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  const s = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.deepEqual(s.mcpServers["load-lock"], { command: NODE, args: [mcpMain] });
  const md = readFileSync(geminiMd, "utf8");
  assert.ok(md.includes(MARKER_BEGIN) && md.includes(MARKER_END));

  r = await runCli(home, ["uninstall", "--harness", "gemini-cli"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(geminiDir), "files and directory removed");
});

test("gemini-cli: uninstall with nothing installed is a harmless no-op", async (t) => {
  const home = tempHome(t);
  const r = await runCli(home, ["uninstall", "--harness", "gemini-cli"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(home, ".gemini")), "no files created by uninstall");
});

test("gemini-cli: aliases `gemini` map to the same installer", async (t) => {
  const home = tempHome(t);
  const r = await runCli(home, ["install", "--harness", "gemini"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.ok(existsSync(join(home, ".gemini", "settings.json")));
});

// ------------------------------------------- marked instructions sections

const SECTION_FILES: Record<string, string> = {
  "claude-code": join(".claude", "CLAUDE.md"),
  codex: join(".codex", "AGENTS.md"),
  "gemini-cli": join(".gemini", "GEMINI.md"),
  "copilot-cli": join(".copilot", "copilot-instructions.md"),
  goose: join(".config", "goose", ".goosehints"),
};
const USER_BEFORE = "# My rules\n\nBe terse.\n";
const USER_AFTER = "\n# Added later\n\nNever push.\n";

for (const [harness, rel] of Object.entries(SECTION_FILES)) {
  const setup = (t: CleanupScope) => {
    const home = tempHome(t);
    const file = join(home, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, USER_BEFORE);
    const env = { XDG_CONFIG_HOME: join(home, ".config"), CODEX_HOME: join(home, ".codex") };
    const cli = async (cmd: string) => {
      const r = await runCli(home, [cmd, "--harness", harness], env);
      assert.equal(r.code, 0, `${cmd} failed: ${r.stderr}`);
      return r.stdout;
    };
    return { file, cli };
  };

  test(`${harness}: uninstall keeps the user's text before and after the section`, async (t) => {
    const { file, cli } = setup(t);
    await cli("install");
    writeFileSync(file, readFileSync(file, "utf8") + USER_AFTER);
    assert.match(await cli("uninstall"), /removed .*section/);
    assert.equal(readFileSync(file, "utf8"), USER_BEFORE + USER_AFTER);
  });

  test(`${harness}: uninstall reports no section removal when there is none`, async (t) => {
    const { file, cli } = setup(t);
    const out = await cli("uninstall");
    assert.doesNotMatch(out, /section/);
    assert.match(out, /nothing to remove/);
    assert.equal(readFileSync(file, "utf8"), USER_BEFORE);
  });

  test(`${harness}: uninstall leaves a section without its end marker and says so`, async (t) => {
    const { file, cli } = setup(t);
    await cli("install");
    const text = readFileSync(file, "utf8").replace(MARKER_END + "\n", "") + USER_AFTER;
    writeFileSync(file, text);
    const out = await cli("uninstall");
    assert.match(out, /left the load-lock section in .*file unchanged.* line 5 has no end marker/);
    assert.doesNotMatch(out, /removed .*section/);
    assert.equal(readFileSync(file, "utf8"), text);
  });
}

test("gemini-cli: markers quoted in the user's text neither block install nor get removed", async (t) => {
  const home = tempHome(t);
  const file = join(home, ".gemini", "GEMINI.md");
  mkdirSync(dirname(file), { recursive: true });
  const quoted = `The policy sits between \`${MARKER_BEGIN}\` and \`${MARKER_END}\`.\n`;
  writeFileSync(file, quoted);
  await runCli(home, ["install", "--harness", "gemini-cli"]);
  assert.equal(count(readFileSync(file, "utf8"), MARKER_BEGIN), 2, "the section is installed");
  await runCli(home, ["uninstall", "--harness", "gemini-cli"]);
  assert.equal(readFileSync(file, "utf8"), quoted);
});

test("gemini-cli: text that is not valid UTF-8 survives install and uninstall", async (t) => {
  const home = tempHome(t);
  const file = join(home, ".gemini", "GEMINI.md");
  mkdirSync(dirname(file), { recursive: true });
  const before = Buffer.concat([Buffer.from("caf\u00e9\n", "latin1"), Buffer.from("caf\u00e9 \u2713\n", "utf8")]);
  writeFileSync(file, before);
  await runCli(home, ["install", "--harness", "gemini-cli"]);
  const installed = readFileSync(file);
  assert.deepEqual(installed.subarray(0, before.length), before);
  writeFileSync(file, Buffer.concat([installed, before]));
  await runCli(home, ["uninstall", "--harness", "gemini-cli"]);
  assert.deepEqual(readFileSync(file), Buffer.concat([before, before]));
});

test("goose: uninstall reports no extension removal when config.yaml holds none", async (t) => {
  const home = tempHome(t);
  const file = join(home, ".config", "goose", "config.yaml");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "GOOSE_MODE: auto\n");
  const r = await runCli(home, ["uninstall", "--harness", "goose"], { XDG_CONFIG_HOME: join(home, ".config") });
  assert.doesNotMatch(r.stdout, /removed/);
  assert.equal(readFileSync(file, "utf8"), "GOOSE_MODE: auto\n");
});

test("removeMdSection: exact bytes around one or several sections", (t) => {
  const home = tempHome(t);
  const file = join(home, "f.md");
  const S = `${MARKER_BEGIN}\npolicy\n${MARKER_END}`;
  const cases: [name: string, text: string, outcome: string, result: string, line?: number][] = [
    ["section alone", `${S}\n`, "removed", ""],
    ["section first", `${S}\nafter\n`, "removed", "after\n"],
    ["no newline at the end of the file", `before\n\n${S}`, "removed", "before\n"],
    ["user text without a final newline", `before\n${S}\n`, "removed", "before"],
    ["lines are never joined", `before\n${S}\nafter\n`, "removed", "before\nafter\n"],
    ["blank line after the section", `before\n${S}\n\nafter\n`, "removed", "before\nafter\n"],
    ["several sections", `a\n\n${S}\nb\n\n${S}\nc\n`, "removed", "a\nb\nc\n"],
    ["CRLF", `a\r\n\r\n${S}\r\nb\r\n`, "removed", "a\r\nb\r\n"],
    ["end marker only", `a\n${MARKER_END}\nb\n`, "absent", `a\n${MARKER_END}\nb\n`],
    ["end marker before the begin one", `${MARKER_END}\n${MARKER_BEGIN}\nb\n`, "left", `${MARKER_END}\n${MARKER_BEGIN}\nb\n`, 2],
    ["markers quoted in prose", `between \`${MARKER_BEGIN}\` and \`${MARKER_END}\`\n`, "absent", `between \`${MARKER_BEGIN}\` and \`${MARKER_END}\`\n`],
    ["begin marker quoted above a section", `see \`${MARKER_BEGIN}\`\n\n${S}\nafter\n`, "removed", `see \`${MARKER_BEGIN}\`\nafter\n`],
    ["markers quoted inside a section", `${MARKER_BEGIN}\nsee ${MARKER_END} and ${MARKER_BEGIN}\n${MARKER_END}\nafter\n`, "removed", "after\n"],
    ["spaces after the markers", `before\n\n${MARKER_BEGIN} \npolicy\n${MARKER_END}\t\nafter\n`, "removed", "before\nafter\n"],
    ["unterminated then complete", `${MARKER_BEGIN}\nuser\n${S}\nb\n`, "left", `${MARKER_BEGIN}\nuser\n${S}\nb\n`, 1],
    ["complete then unterminated", `${S}\nuser\n${MARKER_BEGIN}\nb\n`, "left", `${S}\nuser\n${MARKER_BEGIN}\nb\n`, 5],
  ];
  for (const [name, text, outcome, result, line] of cases) {
    writeFileSync(file, text);
    assert.deepEqual(removeMdSection(file), line === undefined ? { outcome } : { outcome, line }, name);
    assert.equal(readFileSync(file, "utf8"), result, name);
  }
  assert.deepEqual(removeMdSection(join(home, "missing.md")), { outcome: "absent" });
  assert.ok(!existsSync(join(home, "missing.md")));
});

// ------------------------------------------------------------- copilot-cli

test("copilot-cli: install/uninstall round-trip on a populated HOME", async (t) => {
  const home = tempHome(t);
  const copilotDir = join(home, ".copilot");
  mkdirSync(copilotDir, { recursive: true });
  // pre-existing user config that must survive untouched
  writeFileSync(
    join(copilotDir, "mcp-config.json"),
    JSON.stringify({ mcpServers: { fetch: { type: "local", command: "uvx", args: ["mcp-server-fetch"] } } }, null, 2) + "\n",
  );
  writeFileSync(join(copilotDir, "copilot-instructions.md"), "# My instructions\n\nBe terse.\n");

  const cfgFile = join(copilotDir, "mcp-config.json");
  const instructions = join(copilotDir, "copilot-instructions.md");

  // -- install
  let r = await runCli(home, ["install", "--harness", "copilot-cli"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.match(r.stdout, /MCP fallback/i, "installer output must state the MCP-fallback tier");
  assert.match(r.stdout, /no idle wakeup/i, "installer output must not claim wakeup support");

  const s = JSON.parse(readFileSync(cfgFile, "utf8"));
  assert.deepEqual(s.mcpServers.fetch, { type: "local", command: "uvx", args: ["mcp-server-fetch"] }, "unrelated MCP server must be preserved");
  assert.deepEqual(s.mcpServers["load-lock"], { type: "local", command: NODE, args: [mcpMain], env: {}, tools: ["*"] }, "load-lock stdio (type: local) server with absolute paths");

  const md = readFileSync(instructions, "utf8");
  assert.ok(md.includes("# My instructions"), "existing instructions must be preserved");
  assert.equal(count(md, MARKER_BEGIN), 1, "exactly one marked section");
  assert.equal(count(md, MARKER_END), 1, "exactly one section end marker");
  assert.ok(md.includes("wait_ms"), "section teaches the bounded wait");

  // -- idempotent re-install
  r = await runCli(home, ["install", "--harness", "copilot-cli"]);
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  assert.equal(count(readFileSync(instructions, "utf8"), MARKER_BEGIN), 1, "re-install must not duplicate the section");

  // -- uninstall removes exactly our entries
  r = await runCli(home, ["uninstall", "--harness", "copilot-cli"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);

  const s2 = JSON.parse(readFileSync(cfgFile, "utf8"));
  assert.ok(!("load-lock" in s2.mcpServers), "our MCP server key removed");
  assert.ok(s2.mcpServers.fetch, "other MCP servers untouched");

  const md2 = readFileSync(instructions, "utf8");
  assert.ok(!md2.includes(MARKER_BEGIN), "marked section removed");
  assert.ok(md2.includes("# My instructions"), "user instructions untouched");
});

test("copilot-cli: bare HOME install via alias `copilot`; uninstall is clean", async (t) => {
  const home = tempHome(t);
  let r = await runCli(home, ["install", "--harness", "copilot"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  const cfgFile = join(home, ".copilot", "mcp-config.json");
  const instructions = join(home, ".copilot", "copilot-instructions.md");
  assert.ok(existsSync(cfgFile) && existsSync(instructions), "bare install creates both files");
  assert.ok(JSON.parse(readFileSync(cfgFile, "utf8")).mcpServers["load-lock"], "server entry present");

  r = await runCli(home, ["uninstall", "--harness", "copilot-cli"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(home, ".copilot")), "files and directory removed");
});

test("copilot-cli: uninstall with nothing installed is a harmless no-op", async (t) => {
  const home = tempHome(t);
  const r = await runCli(home, ["uninstall", "--harness", "copilot-cli"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(home, ".copilot")), "no files created by uninstall");
});

// -------------------------------------------------------------------- cline

test("cline: round-trip on the default settings path, other rules preserved", async (t) => {
  const home = tempHome(t);
  const settingsDir = join(home, ".cline", "data", "settings");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(
    join(settingsDir, "cline_mcp_settings.json"),
    JSON.stringify({ mcpServers: { fetch: { command: "uvx", args: ["mcp-server-fetch"], env: {}, disabled: false, autoApprove: [] } } }, null, 2) + "\n",
  );
  mkdirSync(join(home, ".cline", "rules"), { recursive: true });
  writeFileSync(join(home, ".cline", "rules", "user-rule.md"), "# User rule\n");

  const cfgFile = join(settingsDir, "cline_mcp_settings.json");
  const ruleFile = join(home, ".cline", "rules", "load-lock.md");

  // -- install (explicitly clear any host CLINE_MCP_SETTINGS_PATH)
  let r = await runCli(home, ["install", "--harness", "cline"], { CLINE_MCP_SETTINGS_PATH: "" });
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.match(r.stdout, /MCP fallback/i);
  assert.match(r.stdout, /no idle wakeup/i);

  const s = JSON.parse(readFileSync(cfgFile, "utf8"));
  assert.deepEqual(s.mcpServers.fetch.command, "uvx", "unrelated MCP server preserved");
  assert.deepEqual(s.mcpServers["load-lock"], { command: NODE, args: [mcpMain], env: {}, disabled: false, autoApprove: [] }, "load-lock stdio entry, Cline shape");
  const rule = readFileSync(ruleFile, "utf8");
  assert.ok(rule.includes("load-lock"), "rule file teaches load-lock");
  assert.ok(existsSync(join(home, ".cline", "rules", "user-rule.md")), "user rule untouched");

  // -- uninstall removes exactly our entries
  r = await runCli(home, ["uninstall", "--harness", "cline"], { CLINE_MCP_SETTINGS_PATH: "" });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  const s2 = JSON.parse(readFileSync(cfgFile, "utf8"));
  assert.ok(!("load-lock" in s2.mcpServers), "our MCP server key removed");
  assert.ok(s2.mcpServers.fetch, "other MCP servers untouched");
  assert.ok(!existsSync(ruleFile), "our rule file removed");
  assert.ok(existsSync(join(home, ".cline", "rules", "user-rule.md")), "user rule preserved");
});

test("cline: honors CLINE_MCP_SETTINGS_PATH and prunes empty dirs on uninstall", async (t) => {
  const home = tempHome(t);
  const custom = join(home, "custom-mcp-settings.json");
  writeFileSync(custom, JSON.stringify({ mcpServers: {} }) + "\n");

  let r = await runCli(home, ["install", "--harness", "cline"], { CLINE_MCP_SETTINGS_PATH: custom });
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.ok("load-lock" in JSON.parse(readFileSync(custom, "utf8")).mcpServers, "entry written to the overridden path");
  assert.ok(!existsSync(join(home, ".cline", "data")), "default settings path not created when overridden");
  assert.ok(existsSync(join(home, ".cline", "rules", "load-lock.md")), "rule file installed");

  r = await runCli(home, ["uninstall", "--harness", "cline"], { CLINE_MCP_SETTINGS_PATH: custom });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(custom), "the overridden file held nothing else");
  assert.ok(!existsSync(join(home, ".cline")), "empty ~/.cline tree pruned");
});

test("cline: uninstall with nothing installed is a harmless no-op", async (t) => {
  const home = tempHome(t);
  const r = await runCli(home, ["uninstall", "--harness", "cline"], { CLINE_MCP_SETTINGS_PATH: "" });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(home, ".cline")), "no files created by uninstall");
});

// ----------------------------------------------------------------- roo-code

test("roo-code: project .roo/mcp.json round-trip; honest note when no global file exists", async (t) => {
  const home = tempHome(t);
  const proj = join(home, "proj");
  mkdirSync(proj, { recursive: true });
  const xdg = join(home, ".config");
  const projMcp = join(proj, ".roo", "mcp.json");

  // -- install with --project
  let r = await runCli(home, ["install", "--harness", "roo-code", "--project", proj], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.match(r.stdout, /MCP fallback/i);
  assert.match(r.stdout, /no idle wakeup/i);
  assert.match(r.stdout, /no global Roo\/Zoo/, "must honestly note it did not find a global mcp_settings.json");

  const s = JSON.parse(readFileSync(projMcp, "utf8"));
  assert.deepEqual(s.mcpServers["load-lock"], { command: NODE, args: [mcpMain], disabled: false }, "project-level stdio entry");
  assert.ok(existsSync(join(home, ".roo", "rules", "load-lock.md")), "global rule file installed");

  // -- idempotent re-install
  r = await runCli(home, ["install", "--harness", "roo-code", "--project", proj], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  assert.equal(Object.keys(JSON.parse(readFileSync(projMcp, "utf8")).mcpServers).length, 1, "still exactly one server");

  // -- uninstall (same --project)
  r = await runCli(home, ["uninstall", "--harness", "roo-code", "--project", proj], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(proj, ".roo")), "project file and directory removed");
  assert.ok(!existsSync(join(home, ".roo", "rules", "load-lock.md")), "our rule file removed");
  assert.ok(!existsSync(join(home, ".roo")), "empty ~/.roo tree pruned");
});

test("roo-code: merges into an existing global mcp_settings.json (never creates one)", async (t) => {
  const home = tempHome(t);
  const proj = join(home, "proj");
  mkdirSync(proj, { recursive: true });
  const xdg = join(home, ".config");
  // Seed the path VS Code really uses on this platform (the installer only
  // merges into files it finds there): ~/Library/Application Support on
  // macOS, $XDG_CONFIG_HOME elsewhere.
  const appData = process.platform === "darwin" ? join(home, "Library", "Application Support") : xdg;
  const globalMcp = join(appData, "Code", "User", "globalStorage", "RooCodeInc.roo-code", "settings", "mcp_settings.json");
  mkdirSync(dirname(globalMcp), { recursive: true });
  writeFileSync(globalMcp, JSON.stringify({ mcpServers: { fetch: { command: "uvx", args: ["mcp-server-fetch"] } } }, null, 2) + "\n");

  let r = await runCli(home, ["install", "--harness", "roo-code", "--project", proj], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  const g = JSON.parse(readFileSync(globalMcp, "utf8"));
  assert.ok("load-lock" in g.mcpServers, "global file (found, not created) got our server");
  assert.deepEqual(g.mcpServers.fetch.command, "uvx", "unrelated global server preserved");

  r = await runCli(home, ["uninstall", "--harness", "roo-code", "--project", proj], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  const g2 = JSON.parse(readFileSync(globalMcp, "utf8"));
  assert.ok(!("load-lock" in g2.mcpServers), "our key removed from the global file");
  assert.ok(g2.mcpServers.fetch, "user's global server untouched");
});

test("roo-code: aliases `roo`/`zoo-code`/`zoo` map to the same installer", async (t) => {
  const home = tempHome(t);
  const proj = join(home, "proj");
  mkdirSync(proj, { recursive: true });
  for (const alias of ["roo", "zoo-code", "zoo"]) {
    const r = await runCli(home, ["install", "--harness", alias, "--project", proj], { XDG_CONFIG_HOME: join(home, ".config") });
    assert.equal(r.code, 0, `install --harness ${alias} failed: ${r.stderr}`);
  }
  const r = await runCli(home, ["uninstall", "--harness", "roo", "--project", proj], { XDG_CONFIG_HOME: join(home, ".config") });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(proj, ".roo")), "uninstalled via alias");
});

// -------------------------------------------------------------------- goose

test("goose: install/uninstall round-trip restores config.yaml and hints exactly", async (t) => {
  const home = tempHome(t);
  const xdg = join(home, ".config");
  const gooseDir = join(xdg, "goose");
  mkdirSync(gooseDir, { recursive: true });
  const beforeCfg = "GOOSE_MODE: auto\n\ndefault_cli: true\n";
  const beforeHints = "# My hints\n\nBe terse.\n";
  writeFileSync(join(gooseDir, "config.yaml"), beforeCfg);
  writeFileSync(join(gooseDir, ".goosehints"), beforeHints);

  const cfgFile = join(gooseDir, "config.yaml");
  const hints = join(gooseDir, ".goosehints");

  // -- install
  let r = await runCli(home, ["install", "--harness", "goose"], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.match(r.stdout, /MCP fallback/i);
  assert.match(r.stdout, /no idle wakeup/i);

  const cfg = readFileSync(cfgFile, "utf8");
  assert.ok(cfg.includes("GOOSE_MODE: auto") && cfg.includes("default_cli: true"), "user keys preserved");
  assert.match(cfg, /extensions:\s*# load-lock-created/, "our tagged extensions key");
  assert.match(cfg, /^\s{2}load-lock:\s*$/m, "load-lock child present");
  assert.match(cfg, /^\s{4}type: stdio\s*$/m, "stdio extension type");
  assert.match(cfg, new RegExp(`^\\s{4}cmd: ${JSON.stringify(NODE).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m"), "absolute node path");
  assert.match(cfg, /# load-lock:begin \(managed by `load-lock install`\)/, "managed-block begin marker");
  assert.ok(readFileSync(hints, "utf8").includes("# My hints"), "user hints preserved");
  assert.equal(count(readFileSync(hints, "utf8"), MARKER_BEGIN), 1, "one marked hints section");

  // -- idempotent re-install: byte-identical
  r = await runCli(home, ["install", "--harness", "goose"], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  assert.equal(readFileSync(cfgFile, "utf8"), cfg, "re-install is byte-identical");
  assert.equal(count(readFileSync(hints, "utf8"), MARKER_BEGIN), 1, "no duplicate hints section");

  // -- uninstall restores the user's bytes exactly
  r = await runCli(home, ["uninstall", "--harness", "goose"], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.equal(readFileSync(cfgFile, "utf8"), beforeCfg, "config.yaml restored byte-for-byte");
  assert.equal(readFileSync(hints, "utf8"), beforeHints, "hints restored byte-for-byte");
});

test("goose: replaces a colliding unmarked load-lock child, preserves siblings", async (t) => {
  const home = tempHome(t);
  const xdg = join(home, ".config");
  const gooseDir = join(xdg, "goose");
  mkdirSync(gooseDir, { recursive: true });
  writeFileSync(
    join(gooseDir, "config.yaml"),
    "GOOSE_MODE: auto\n" +
      "\n" +
      "extensions:\n" +
      "  developer:\n" +
      "    type: stdio\n" +
      "    cmd: /usr/local/bin/my-server\n" +
      "  load-lock:\n" +
      "    type: stdio\n" +
      "    cmd: old-load-lock-server\n",
  );

  const cfgFile = join(gooseDir, "config.yaml");
  let r = await runCli(home, ["install", "--harness", "goose"], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  const cfg = readFileSync(cfgFile, "utf8");
  assert.ok(!cfg.includes("old-load-lock-server"), "colliding unmarked load-lock child replaced, not duplicated");
  assert.ok(cfg.includes("/usr/local/bin/my-server"), "sibling extension preserved");
  assert.equal(count(cfg, "\n  load-lock:"), 1, "exactly one load-lock child key (no YAML duplicate)");

  r = await runCli(home, ["uninstall", "--harness", "goose"], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  const after = readFileSync(cfgFile, "utf8");
  assert.ok(after.includes("/usr/local/bin/my-server"), "sibling extension still there after uninstall");
  assert.ok(!after.includes("load-lock:begin"), "our managed block gone");
});

test("goose: refuses flow-style extensions instead of guessing", async (t) => {
  const home = tempHome(t);
  const xdg = join(home, ".config");
  const gooseDir = join(xdg, "goose");
  mkdirSync(gooseDir, { recursive: true });
  const before = "extensions: { developer: 1 }\n";
  writeFileSync(join(gooseDir, "config.yaml"), before);

  const r = await runCli(home, ["install", "--harness", "goose"], { XDG_CONFIG_HOME: xdg });
  assert.notEqual(r.code, 0, "flow-style extensions must fail the install");
  assert.match(r.stderr + r.stdout, /flow|block mapping/i, "error must explain the refusal");
  assert.equal(readFileSync(join(gooseDir, "config.yaml"), "utf8"), before, "file untouched on refusal");
});

const GOOSE_BEGIN = "# load-lock:begin (managed by `load-lock install`)";
const GOOSE_END = "# load-lock:end";
const GOOSE_REST = "  developer:\n    enabled: true\nGOOSE_MODE: auto\n";

for (const [what, damage, says] of [
  ["no end marker", (s) => s.replace(`  ${GOOSE_END}\n`, ""), /begin marker on line 2 has no end marker, "# load-lock:end", after it/],
  ["no end marker, CRLF", (s) => s.replace(`  ${GOOSE_END}\n`, "").replaceAll("\n", "\r\n"), /begin marker on line 2 has no end marker/],
  ["no begin marker", (s) => s.replace(`  ${GOOSE_BEGIN}\n`, ""), /end marker on line 8 has no begin marker/],
  ["a second begin marker before the end one", (s) => s.replace(`  ${GOOSE_END}\n`, `  ${GOOSE_BEGIN}\n  ${GOOSE_END}\n`), /begin marker on line 2 has no end marker/],
  ["a second end marker", (s) => s + `  ${GOOSE_END}\n`, /end marker on line 13 has no begin marker/],
  ["another extension before the end marker", (s) => s.replace(`  ${GOOSE_END}\n`, `  other:\n    enabled: true\n  ${GOOSE_END}\n`), /line 9, between its markers, is not part of it/],
  ["another extension after the begin marker", (s) => s.replace(`  ${GOOSE_BEGIN}\n`, `  ${GOOSE_BEGIN}\n  other:\n    enabled: true\n`), /line 3, between its markers, is not part of it/],
  ["the end marker at its end", (s) => s.replace(`  ${GOOSE_END}\n`, "") + `  ${GOOSE_END}\n`, /line 9, between its markers, is not part of it/],
] as [string, (block: string) => string, RegExp][]) {
  test(`goose: a config.yaml with ${what} is left as it is by install, uninstall and setup (#46)`, async (t) => {
    const home = tempHome(t);
    const env = configEnv(home);
    const file = join(home, ".config", "goose", "config.yaml");
    const hints = join(home, ".config", "goose", ".goosehints");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `extensions:\n${GOOSE_REST}`);
    assert.equal((await runCli(home, ["install", "--harness", "goose"], env)).code, 0);
    const text = damage(readFileSync(file, "utf8"));
    writeFileSync(file, text);

    for (const cmd of [["uninstall", "--harness", "goose"], ["install", "--harness", "goose"], ["setup", "--yes", "--project", home]]) {
      const r = await runCli(home, cmd, env);
      const out = r.stdout + r.stderr;
      assert.equal(readFileSync(file, "utf8"), text, `${cmd[0]} leaves the file`);
      assert.equal(r.code, 65, `${cmd[0]}: ${out}`);
      assert.match(out, says, cmd[0]);
      assert.ok(out.includes(file) && out.includes("the file was left unchanged"), out);
      if (cmd[0] !== "uninstall") assert.match(out, /by hand:\n[^]*load-lock:\n/, "with the entry to add");
      assert.doesNotMatch(out, /not written by load-lock install/);
      assert.ok(!existsSync(hints), "uninstall removes the hints, a refused install writes none");
    }
  });
}

test("goose: a block with keys, comments and blank lines added to its entry, or without its entry, is still replaced and removed whole (#46)", async (t) => {
  for (const edit of [
    (s: string) => s.replace(`  ${GOOSE_END}\n`, `\n    # slow\n  # mine\n    timeout: 300\n  ${GOOSE_END}\n`),
    (s: string) => s.replace("  load-lock:\n", '  "load-lock":\n'),
    (s: string) => s.replace(/ {2}load-lock:\n( {4}.*\n)+/, ""),
  ]) {
    const home = tempHome(t);
    const env = configEnv(home);
    const file = join(home, ".config", "goose", "config.yaml");
    mkdirSync(dirname(file), { recursive: true });
    const before = `extensions:\n${GOOSE_REST}`;
    writeFileSync(file, before);
    assert.equal((await runCli(home, ["install", "--harness", "goose"], env)).code, 0);
    const installed = readFileSync(file, "utf8");
    for (const [cmd, after] of [["install", installed], ["uninstall", before]]) {
      writeFileSync(file, edit(installed));
      assert.notEqual(readFileSync(file, "utf8"), installed);
      const r = await runCli(home, [cmd, "--harness", "goose"], env);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.equal(readFileSync(file, "utf8"), after, cmd);
    }
  }
});

test("goose: with both markers, text after the block survives install and uninstall (#46)", async (t) => {
  for (const eol of ["\n", "\r\n"]) {
    const home = tempHome(t);
    const env = configEnv(home);
    const file = join(home, ".config", "goose", "config.yaml");
    mkdirSync(dirname(file), { recursive: true });
    const before = `extensions:\n${GOOSE_REST}`.replaceAll("\n", eol);
    writeFileSync(file, before);
    assert.equal((await runCli(home, ["install", "--harness", "goose"], env)).code, 0);
    writeFileSync(file, readFileSync(file, "utf8").replace(/\r?\n/g, eol));
    for (const cmd of ["install", "uninstall"]) {
      const r = await runCli(home, [cmd, "--harness", "goose"], env);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.equal(count(readFileSync(file, "utf8"), "load-lock:begin"), cmd === "install" ? 1 : 0);
    }
    assert.equal(readFileSync(file, "utf8"), before);
  }
});

test("goose: bare HOME install creates files; uninstall cleans them completely", async (t) => {
  const home = tempHome(t);
  const xdg = join(home, ".config");
  const gooseDir = join(xdg, "goose");

  let r = await runCli(home, ["install", "--harness", "goose"], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.ok(existsSync(join(gooseDir, "config.yaml")), "config.yaml created");
  assert.ok(existsSync(join(gooseDir, ".goosehints")), "global hints created");

  r = await runCli(home, ["uninstall", "--harness", "goose"], { XDG_CONFIG_HOME: xdg });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(gooseDir), "everything we created removed");
});

test("goose: uninstall with nothing installed is a harmless no-op", async (t) => {
  const home = tempHome(t);
  const r = await runCli(home, ["uninstall", "--harness", "goose"], { XDG_CONFIG_HOME: join(home, ".config") });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(home, ".config", "goose")), "no files created by uninstall");
});

// --------------------------------------------------------------- claude-code

test("claude-code: install/uninstall round-trip on a populated HOME; re-install never duplicates hooks", async (t) => {
  const home = tempHome(t);
  const claudeDir = join(home, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  // pre-existing user config that must survive untouched
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({ mcpServers: { fetch: { type: "stdio", command: "uvx", args: ["mcp-server-fetch"] } } }, null, 2) + "\n",
  );
  writeFileSync(
    join(claudeDir, "settings.json"),
    JSON.stringify(
      {
        theme: "dark",
        hooks: {
          PreToolUse: [{ hooks: [{ type: "command", command: "/usr/local/bin/guard" }] }],
          Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/user-stop" }] }],
        },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(claudeDir, "CLAUDE.md"), "# My rules\n\nBe terse.\n");

  const claudeJson = join(home, ".claude.json");
  const settingsFile = join(claudeDir, "settings.json");
  const claudeMd = join(claudeDir, "CLAUDE.md");

  // -- install
  let r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);

  const s = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.equal(s.theme, "dark", "unrelated user settings preserved");
  assert.equal(s.hooks.PreToolUse.length, 2, "user PreToolUse hook preserved, ours appended");
  assert.equal(s.hooks.PreToolUse[0].hooks[0].command, "/usr/local/bin/guard");
  assert.equal(s.hooks.SessionStart.length, 2, "our policy hook + await-offer watcher");
  assert.ok(s.hooks.SessionStart[0].hooks[0].command.includes(shellQuote(cliMainPath)), "command embeds the quoted cli path");
  assert.ok(s.hooks.SessionStart[0].hooks[0].command.endsWith("hook claude-code session-start"));
  assert.equal(s.hooks.SessionStart[1].hooks[0].async, true, "await-offer watcher is async");
  assert.ok(s.hooks.SessionStart[1].hooks[0].command.endsWith("hook claude-code await-offer"));
  assert.equal(s.hooks.Stop.length, 3, "user Stop hook preserved, ours appended");
  assert.equal(s.hooks.Stop[0].hooks[0].command, "/usr/local/bin/user-stop", "user's stop hook untouched");
  assert.ok(s.hooks.Stop[1].hooks[0].command.endsWith("hook claude-code stop"));
  assert.ok(s.hooks.Stop[2].hooks[0].command.endsWith("hook claude-code await-offer"));
  const plugin = JSON.parse(readFileSync(join(REPO_ROOT, "plugins", "claude-code", "hooks", "hooks.json"), "utf8")).hooks;
  assert.deepEqual(Object.keys(s.hooks).sort(), ["PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop"]);
  const shape = (groups: any[]) => groups.map((g) => [g.matcher, ...g.hooks.map(({ command, ...rest }: any) => ({ sub: command.split(" ").pop(), ...rest }))]);
  assert.deepEqual(shape(s.hooks.PreToolUse.slice(1)), shape(plugin.PreToolUse));
  assert.deepEqual(shape(s.hooks.PostToolUse), shape(plugin.PostToolUse));
  assert.deepEqual(shape(s.hooks.SessionStart), shape(plugin.SessionStart), "the plugin's hooks, timeouts included");
  assert.deepEqual(shape(s.hooks.Stop.slice(1)), shape(plugin.Stop));
  assert.deepEqual(shape(s.hooks.SessionEnd), shape(plugin.SessionEnd));

  const cj = JSON.parse(readFileSync(claudeJson, "utf8"));
  assert.deepEqual(cj.mcpServers.fetch, { type: "stdio", command: "uvx", args: ["mcp-server-fetch"] }, "user MCP server preserved");
  assert.deepEqual(cj.mcpServers["load-lock"], { type: "stdio", command: NODE, args: [mcpMain] }, "our MCP server shape");

  const md = readFileSync(claudeMd, "utf8");
  assert.ok(md.includes("# My rules"), "existing CLAUDE.md content preserved");
  assert.equal(count(md, MARKER_BEGIN), 1, "exactly one marked section");
  assert.ok(!md.includes("mcp__"), "section names tools neutrally (plugin tools are namespaced differently)");
  assert.ok(existsSync(join(claudeDir, "skills", "load-lock", "SKILL.md")), "skill installed");

  // -- idempotent re-install: no duplicate hook entries (issue #19)
  r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  const s2 = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.equal(s2.hooks.SessionStart.length, 2, "re-install must not duplicate SessionStart entries");
  assert.equal(s2.hooks.Stop.length, 3, "re-install must not duplicate Stop entries");
  assert.equal(s2.hooks.SessionEnd.length, 1, "nor the SessionEnd one");
  assert.equal(s2.hooks.PreToolUse.length, 2, "nor the PreToolUse one");
  assert.equal(count(readFileSync(claudeMd, "utf8"), MARKER_BEGIN), 1, "re-install must not duplicate the section");

  // -- uninstall removes exactly our entries
  r = await runCli(home, ["uninstall", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);

  const s3 = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.deepEqual(Object.keys(s3.hooks).sort(), ["PreToolUse", "Stop"], "our entries removed");
  assert.equal(s3.hooks.Stop.length, 1, "only the user's Stop hook remains");
  assert.equal(s3.hooks.Stop[0].hooks[0].command, "/usr/local/bin/user-stop");
  assert.deepEqual(s3.hooks.PreToolUse, [{ hooks: [{ type: "command", command: "/usr/local/bin/guard" }] }], "only the user's PreToolUse hook remains");
  assert.equal(s3.theme, "dark", "unrelated settings survive uninstall");

  const cj2 = JSON.parse(readFileSync(claudeJson, "utf8"));
  assert.ok(!("load-lock" in cj2.mcpServers), "our MCP server key removed");
  assert.ok(cj2.mcpServers.fetch, "user MCP server untouched");

  const md2 = readFileSync(claudeMd, "utf8");
  assert.ok(!md2.includes(MARKER_BEGIN), "marked section removed");
  assert.ok(md2.includes("# My rules"), "user markdown untouched");
  assert.ok(!existsSync(join(claudeDir, "skills")), "our skill removed");
});

test("claude-code: bare HOME install then uninstall removes exactly what we added", async (t) => {
  const home = tempHome(t);
  let r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  const settingsFile = join(home, ".claude", "settings.json");
  assert.ok(existsSync(settingsFile), "settings.json created");

  r = await runCli(home, ["uninstall", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.deepEqual(readdirSync(home), [], "every file was ours alone — removed");
});

test("claude-code: an ACE-stamped skill survives install and uninstall byte for byte (#89)", async (t) => {
  const home = tempHome(t);
  const skillDir = join(home, ".claude", "skills", "load-lock");
  mkdirSync(skillDir, { recursive: true });
  const aceSkill = "---\nname: load-lock\ndescription: from ACE\n---\nACE copy\n";
  const stamp = JSON.stringify({ artifact: "load-lock", version: "1.4.0" }) + "\n";
  writeFileSync(join(skillDir, "SKILL.md"), aceSkill);
  writeFileSync(join(skillDir, ".ace.json"), stamp);

  let r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.match(r.stdout, /kept the skill .*managed by ACE/);
  assert.equal(readFileSync(join(skillDir, "SKILL.md"), "utf8"), aceSkill, "install must not overwrite ACE's skill");
  // the rest of the loose wiring is still installed
  const cj = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
  assert.ok(cj.mcpServers["load-lock"], "MCP server installed");

  r = await runCli(home, ["uninstall", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.match(r.stdout, /kept the skill .*managed by ACE/);
  assert.equal(readFileSync(join(skillDir, "SKILL.md"), "utf8"), aceSkill, "uninstall must not delete ACE's skill");
  assert.equal(readFileSync(join(skillDir, ".ace.json"), "utf8"), stamp, "ACE stamp untouched");
});

test("claude-code: a symlinked skill dir is neither written through nor removed (#89)", async (t) => {
  const home = tempHome(t);
  const checkout = join(home, "dev", "skill");
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, "SKILL.md"), "mine\n");
  mkdirSync(join(home, ".claude", "skills"), { recursive: true });
  symlinkSync(checkout, join(home, ".claude", "skills", "load-lock"));

  let r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.equal(readFileSync(join(checkout, "SKILL.md"), "utf8"), "mine\n", "install must not write through the symlink");
  r = await runCli(home, ["uninstall", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(lstatSync(join(home, ".claude", "skills", "load-lock")).isSymbolicLink(), "symlink kept");
});

test("claude-code: uninstall with nothing installed is a harmless no-op", async (t) => {
  const home = tempHome(t);
  const r = await runCli(home, ["uninstall", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(home, ".claude")), "no files created by uninstall");
  assert.ok(!existsSync(join(home, ".claude.json")), "no files created by uninstall");
});

// claude-code plugin migration (#62)

const VALID = "claude-code, opencode, codex, cursor, gemini-cli, copilot-cli, cline, roo-code, goose, omac";

test("a harness that is missing or unknown exits 64 with one line and the valid names, and nothing is written (#23)", async (t) => {
  const home = tempHome(t);
  const cases: [string[], string][] = [
    [["install"], `install: --harness is required (valid: ${VALID}, generic)`],
    [["install", "--harness", "claud-code"], `install: unknown harness "claud-code" (valid: ${VALID}, generic)`],
    [["install", "--harness", "all", "--json"], `install: unknown harness "all" (valid: ${VALID}, generic)`],
    [["uninstall"], `uninstall: --harness is required (valid: ${VALID})`],
    [["uninstall", "--harness", "generic"], `uninstall: unknown harness "generic" (valid: ${VALID})`],
    [["install", "--harness", "opencode", "--pin", "latest"], 'install: --pin must be path, version or none (got "latest")'],
    [["install", "--harness", "codex", "--pin", "latest"], 'install: --pin must be path, version or none (got "latest")'],
    [["install", "--harness", "opencode", "--pin", ""], 'install: --pin must be path, version or none (got "")'],
  ];
  for (const [args, message] of cases) {
    const r = await runCli(home, args);
    assert.deepEqual([r.code, r.stdout, r.stderr], [64, "", `load-lock: ${message}\n`], args.join(" "));
  }
  for (const action of ["install", "uninstall"]) {
    const r = await runCli(home, [action, "--harness", "hermes"]);
    assert.equal(r.code, 64);
    assert.match(r.stderr, /plugins\/hermes\/README\.md/);
    assert.ok(r.stderr.includes(VALID));
  }
  assert.deepEqual(readdirSync(home), []);
});

test("install and uninstall --json print one document with every step (#23)", async (t) => {
  const home = tempHome(t);
  const geminiMd = join(home, ".gemini", "GEMINI.md");
  const json = async (action: string, harness: string, code = 0) => {
    const r = await runCli(home, [action, "--harness", harness, "--json"]);
    assert.equal(r.code, code, r.stderr);
    const doc = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(doc), ["harness", "action", "steps"]);
    assert.equal(doc.action, action);
    return doc;
  };

  const installed = await json("install", "gemini");
  assert.equal(installed.harness, "gemini-cli");
  assert.ok(installed.steps.some((s: string) => s.includes(geminiMd)), installed.steps.join("\n"));

  writeFileSync(geminiMd, readFileSync(geminiMd, "utf8").replace(MARKER_END + "\n", ""));
  assert.ok((await json("install", "gemini")).steps.some((s: string) => /has no end marker/.test(s)));
  rmSync(geminiMd);

  const settings = join(home, ".gemini", "settings.json");
  const wired = readFileSync(settings, "utf8");
  writeFileSync(settings, wired + "x");
  assert.ok((await json("uninstall", "gemini", 65)).steps.some((s: string) => s.includes(`${settings} is not valid JSON`)));
  writeFileSync(settings, wired);
  assert.ok((await json("uninstall", "gemini")).steps.some((s: string) => s.startsWith("removed ")));
  assert.deepEqual((await json("uninstall", "gemini")).steps, ["nothing to remove"]);

  const generic = await json("install", "generic");
  assert.equal(generic.harness, "generic");
  assert.ok(generic.steps.some((s: string) => s.includes(mcpMain)));
});

test("generic: the snippet lists the tools the MCP server registers (#23)", async (t) => {
  const mcp = await connectMcp(t, await startDaemon(t));
  const registered = (await mcp.listTools()).tools.map((tool) => tool.name);
  const r = await runCli(tempHome(t), ["install", "--harness", "generic"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(/^Tools: (.+)\.$/m.exec(r.stdout)![1].split(", ").sort(), registered.sort());
});

const notRoot = { skip: process.getuid?.() === 0 };

const PLUGIN_KEY = "load-lock-plugin@load-lock";

/** `doctor --json` against a temp HOME and a state dir no daemon ever runs in. */
async function doctorMode(home: string): Promise<{ mode: string; warnings: string[] }> {
  const state = join(home, "st");
  const r = await runCli(home, ["doctor", "--json"], {
    LOAD_LOCK_STATE_DIR: state,
    LOAD_LOCK_SOCKET: join(state, "d.sock"),
    LOAD_LOCK_NO_SPAWN: "1",
  });
  assert.equal(r.code, 69, `no daemon runs: ${r.stderr}`);
  const rep = JSON.parse(r.stdout);
  return { mode: rep.claudeCodeMode, warnings: rep.warnings };
}

function enablePlugin(home: string, on: boolean) {
  const file = join(home, ".claude", "settings.json");
  const s = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  s.enabledPlugins = { ...s.enabledPlugins, [PLUGIN_KEY]: on };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
}

test("claude-code: loose → plugin migration, --legacy, uninstall; doctor reports the mode", async (t) => {
  const home = tempHome(t);
  const claudeDir = join(home, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { fetch: { command: "uvx" } } }, null, 2) + "\n");
  writeFileSync(
    join(claudeDir, "settings.json"),
    JSON.stringify({ theme: "dark", hooks: { Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/user-stop" }] }] } }, null, 2) + "\n",
  );
  writeFileSync(join(claudeDir, "CLAUDE.md"), "# My rules\n");
  const claudeJson = join(home, ".claude.json");
  const settingsFile = join(claudeDir, "settings.json");
  const claudeMd = join(claudeDir, "CLAUDE.md");
  const skill = join(claudeDir, "skills", "load-lock", "SKILL.md");

  let r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.equal((await doctorMode(home)).mode, "loose");

  // the user enables the plugin: both are active, doctor flags it
  enablePlugin(home, true);
  let d = await doctorMode(home);
  assert.equal(d.mode, "both");
  assert.ok(d.warnings.some((w) => /plugin and the loose/.test(w)), "doctor flags both");

  // -- install moves the loose entries out, reporting each step
  r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `migrating install failed: ${r.stderr}`);
  assert.match(r.stdout, new RegExp(`plugin ${PLUGIN_KEY} is enabled`));
  assert.match(r.stdout, /removed mcpServers\.load-lock/);
  assert.match(r.stdout, /removed load-lock hooks/);
  assert.match(r.stdout, /removed the load-lock section/);
  let cj = JSON.parse(readFileSync(claudeJson, "utf8"));
  assert.ok(!("load-lock" in cj.mcpServers), "loose MCP server removed");
  assert.ok(cj.mcpServers.fetch, "user MCP server untouched");
  let s = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.ok(!("SessionStart" in s.hooks), "loose SessionStart hooks removed");
  assert.ok(!("SessionEnd" in s.hooks), "loose SessionEnd hook removed");
  assert.deepEqual(s.hooks.Stop, [{ hooks: [{ type: "command", command: "/usr/local/bin/user-stop" }] }], "user hook untouched");
  assert.equal(s.enabledPlugins[PLUGIN_KEY], true, "plugin state untouched");
  assert.equal(s.theme, "dark");
  assert.equal(readFileSync(claudeMd, "utf8"), "# My rules\n", "CLAUDE.md section removed exactly");
  assert.ok(existsSync(skill), "the skill stays (the plugin ships none)");
  assert.equal((await doctorMode(home)).mode, "plugin");

  // a second run is a no-op
  r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /no loose MCP server, hooks or CLAUDE\.md section to remove/);

  // -- --legacy keeps the loose install next to the plugin
  r = await runCli(home, ["install", "--harness", "claude-code", "--legacy"]);
  assert.equal(r.code, 0, `legacy install failed: ${r.stderr}`);
  assert.match(r.stdout, /--legacy: plugin .* is enabled too/);
  cj = JSON.parse(readFileSync(claudeJson, "utf8"));
  assert.ok(cj.mcpServers["load-lock"], "--legacy installs the loose MCP server");
  s = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.equal(s.hooks.SessionStart.length, 2, "--legacy installs the loose hooks");
  assert.equal((await doctorMode(home)).mode, "both");

  // -- uninstall removes loose entries only and points at /plugin uninstall
  r = await runCli(home, ["uninstall", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.match(r.stdout, new RegExp(`/plugin uninstall ${PLUGIN_KEY}`));
  s = JSON.parse(readFileSync(settingsFile, "utf8"));
  assert.equal(s.enabledPlugins[PLUGIN_KEY], true, "uninstall never edits plugin state");
  assert.ok(!("SessionStart" in s.hooks), "loose hooks removed");
  cj = JSON.parse(readFileSync(claudeJson, "utf8"));
  assert.ok(!("load-lock" in cj.mcpServers), "loose MCP server removed");
  assert.equal(readFileSync(claudeMd, "utf8"), "# My rules\n");
  assert.ok(!existsSync(skill), "our skill removed");
  assert.equal((await doctorMode(home)).mode, "plugin");
});

test("claude-code: the plugin migration keeps text around the section, and leaves one without its end marker", async (t) => {
  const home = tempHome(t);
  const claudeMd = join(home, ".claude", "CLAUDE.md");
  mkdirSync(dirname(claudeMd), { recursive: true });
  writeFileSync(claudeMd, USER_BEFORE);
  await runCli(home, ["install", "--harness", "claude-code"]);
  const installed = readFileSync(claudeMd, "utf8");
  enablePlugin(home, true);

  const unterminated = installed.replace(MARKER_END + "\n", "") + USER_AFTER;
  writeFileSync(claudeMd, unterminated);
  let r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.match(r.stdout, /left the load-lock section in .*file unchanged.* line 5 has no end marker/);
  assert.equal(readFileSync(claudeMd, "utf8"), unterminated);

  writeFileSync(claudeMd, installed + USER_AFTER);
  r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.match(r.stdout, /removed the load-lock section/);
  assert.equal(readFileSync(claudeMd, "utf8"), USER_BEFORE + USER_AFTER);
});

test("claude-code: with the plugin enabled, a broken .claude.json without an entry of ours stops neither install nor setup (#23)", async (t) => {
  for (const command of [["install", "--harness", "claude-code"], ["setup", "--yes"]]) {
    const home = tempHome(t);
    assert.equal((await runCli(home, ["install", "--harness", "claude-code"])).code, 0);
    enablePlugin(home, true);
    const claudeJson = join(home, ".claude.json");
    writeFileSync(claudeJson, "{ // mine\n}\n");
    const r = await runCli(home, [...command, "--project", home]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /removed load-lock hooks/);
    assert.match(r.stdout, /left .*\.claude\.json as it is: it is not valid JSON/);
    assert.equal(readFileSync(claudeJson, "utf8"), "{ // mine\n}\n");
    assert.equal((await doctorMode(home)).mode, "plugin");
  }
});

test("claude-code: uninstall passes over a broken .claude.json that names no entry of ours, and not over one that may (#37)", notRoot, async (t) => {
  for (const [text, mode, code] of [
    ["{ // mine\n}\n", 0o600, 0],
    ['{ "mcpServers": { "load-lock": {} }, }\n', 0o600, 65],
    ["{}\n", 0o000, 65],
  ] as const) {
    const home = tempHome(t);
    const claudeJson = join(home, ".claude.json");
    assert.equal((await runCli(home, ["install", "--harness", "claude-code"])).code, 0);
    writeFileSync(claudeJson, text);
    chmodSync(claudeJson, mode);
    const r = await runCli(home, ["uninstall", "--harness", "claude-code"]);
    chmodSync(claudeJson, 0o600);
    assert.equal(r.code, code, r.stdout + r.stderr);
    if (code === 0) assert.match(r.stdout, /uninstalled for[^]*left .*\.claude\.json as it is: it is not valid JSON/);
    else assert.match(r.stdout, /is incomplete/);
    assert.equal(readFileSync(claudeJson, "utf8"), text);
    assert.deepEqual(tree(home).filter((f) => f.startsWith(".claude/")), []);
  }
});

test("--json says on stderr of a policy section that uninstall, or the plugin cleanup, leaves to the user (#23)", async (t) => {
  for (const [harness, file, action] of [["gemini-cli", ".gemini/GEMINI.md", "uninstall"], ["claude-code", ".claude/CLAUDE.md", "install"]]) {
    const home = tempHome(t);
    await runCli(home, ["install", "--harness", harness]);
    const md = join(home, file);
    writeFileSync(md, readFileSync(md, "utf8").replace(MARKER_END + "\n", ""));
    if (harness === "claude-code") enablePlugin(home, true);
    const r = await runCli(home, [action, "--harness", harness, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const left = JSON.parse(r.stdout).steps.at(-1);
    assert.match(left, /left the load-lock section in .* has no end marker/);
    assert.equal(r.stderr, `load-lock: ${left}\n`);
  }
});

test("claude-code: a disabled plugin doesn't stop the loose install", async (t) => {
  const home = tempHome(t);
  enablePlugin(home, false);
  const r = await runCli(home, ["install", "--harness", "claude-code"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  const cj = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
  assert.ok(cj.mcpServers["load-lock"], "loose MCP server installed");
  assert.equal((await doctorMode(home)).mode, "loose");
});

// --------------------------------------------------------------------- codex

test("codex: install/uninstall round-trip on a populated HOME; re-install never duplicates hooks", async (t) => {
  const home = tempHome(t);
  const codexDir = join(home, ".codex");
  mkdirSync(codexDir, { recursive: true });
  // pre-existing user config that must survive untouched
  writeFileSync(
    join(codexDir, "hooks.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [{ hooks: [{ type: "command", command: "/usr/local/bin/guard" }] }],
          Stop: [{ hooks: [{ type: "command", command: "/usr/local/bin/user-stop" }] }],
        },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(codexDir, "config.toml"), 'model = "gpt-5.2"\n');
  writeFileSync(join(codexDir, "AGENTS.md"), "# My codex rules\n");

  const hooksFile = join(codexDir, "hooks.json");
  const tomlFile = join(codexDir, "config.toml");
  const agentsMd = join(codexDir, "AGENTS.md");

  // -- install
  let r = await runCli(home, ["install", "--harness", "codex"], { CODEX_HOME: codexDir });
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);

  const h = JSON.parse(readFileSync(hooksFile, "utf8"));
  assert.equal(h.hooks.PreToolUse.length, 2, "the user's PreToolUse hook preserved, ours appended");
  assert.equal(h.hooks.PreToolUse[0].hooks[0].command, "/usr/local/bin/guard");
  assert.equal(h.hooks.PreToolUse[1].matcher, "^Bash$");
  assert.ok(h.hooks.PreToolUse[1].hooks[0].command.endsWith("hook codex check-command"));
  assert.equal(h.hooks.SessionStart.length, 1, "one SessionStart entry (ours)");
  assert.equal(h.hooks.SessionStart[0].matcher, "startup|resume|clear|compact|fork", "SessionStart matcher preserved");
  assert.ok(h.hooks.SessionStart[0].hooks[0].command.includes(shellQuote(cliMainPath)), "command embeds the quoted cli path");
  assert.ok(h.hooks.SessionStart[0].hooks[0].command.endsWith("hook codex session-start"));
  assert.equal(h.hooks.SubagentStart.length, 1, "one SubagentStart entry (ours)");
  assert.equal(h.hooks.SubagentStart[0].matcher, "*");
  assert.ok(h.hooks.SubagentStart[0].hooks[0].command.endsWith("hook codex subagent-start"));
  assert.equal(h.hooks.Stop.length, 2, "user Stop hook preserved, ours appended");
  assert.equal(h.hooks.Stop[0].hooks[0].command, "/usr/local/bin/user-stop", "user's stop hook untouched");
  assert.ok(h.hooks.Stop[1].hooks[0].command.endsWith("hook codex stop"));

  const toml = readFileSync(tomlFile, "utf8");
  assert.ok(toml.includes('model = "gpt-5.2"'), "user toml keys preserved");
  assert.equal(count(toml, "[mcp_servers.load-lock]"), 1, "exactly one toml block appended");

  const md = readFileSync(agentsMd, "utf8");
  assert.ok(md.includes("# My codex rules"), "existing AGENTS.md content preserved");
  assert.equal(count(md, MARKER_BEGIN), 1, "exactly one marked section");
  assert.ok(!md.includes("mcp__"), "section names tools neutrally");

  // -- idempotent re-install: no duplicate hook entries (issue #19)
  r = await runCli(home, ["install", "--harness", "codex"], { CODEX_HOME: codexDir });
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  const h2 = JSON.parse(readFileSync(hooksFile, "utf8"));
  assert.equal(h2.hooks.SessionStart.length, 1, "re-install must not duplicate SessionStart entries");
  assert.equal(h2.hooks.SubagentStart.length, 1, "re-install must not duplicate SubagentStart entries");
  assert.equal(h2.hooks.Stop.length, 2, "re-install must not duplicate Stop entries");
  assert.equal(h2.hooks.PreToolUse.length, 2, "re-install must not duplicate PreToolUse entries");
  assert.equal(count(readFileSync(agentsMd, "utf8"), MARKER_BEGIN), 1, "re-install must not duplicate the section");

  // -- uninstall removes exactly our entries
  r = await runCli(home, ["uninstall", "--harness", "codex"], { CODEX_HOME: codexDir });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);

  const h3 = JSON.parse(readFileSync(hooksFile, "utf8"));
  assert.ok(!("SessionStart" in h3.hooks), "our SessionStart entries removed");
  assert.ok(!("SubagentStart" in h3.hooks), "our SubagentStart entries removed");
  assert.equal(h3.hooks.Stop.length, 1, "only the user's Stop hook remains");
  assert.equal(h3.hooks.Stop[0].hooks[0].command, "/usr/local/bin/user-stop");
  assert.deepEqual(h3.hooks.PreToolUse, [{ hooks: [{ type: "command", command: "/usr/local/bin/guard" }] }], "only the user's PreToolUse hook remains");

  const toml2 = readFileSync(tomlFile, "utf8");
  assert.ok(!toml2.includes("[mcp_servers.load-lock]"), "our toml block removed");
  assert.ok(toml2.includes('model = "gpt-5.2"'), "user toml keys survive uninstall");

  const md2 = readFileSync(agentsMd, "utf8");
  assert.ok(!md2.includes(MARKER_BEGIN), "marked section removed");
  assert.ok(md2.includes("# My codex rules"), "user markdown untouched");
});

test("codex: bare HOME install then uninstall removes exactly what we added", async (t) => {
  const home = tempHome(t);
  const codexDir = join(home, ".codex");
  let r = await runCli(home, ["install", "--harness", "codex"], { CODEX_HOME: codexDir });
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  const hooksFile = join(codexDir, "hooks.json");
  assert.ok(existsSync(hooksFile), "hooks.json created");

  r = await runCli(home, ["uninstall", "--harness", "codex"], { CODEX_HOME: codexDir });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.deepEqual(readdirSync(codexDir), [], "every file was ours alone; the CODEX_HOME Codex is given must exist");
});

test("codex: uninstall with nothing installed is a harmless no-op", async (t) => {
  const home = tempHome(t);
  const r = await runCli(home, ["uninstall", "--harness", "codex"], { CODEX_HOME: join(home, ".codex") });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(home, ".codex")), "no files created by uninstall");
});

test("codex: with an empty CODEX_HOME, install, setup and uninstall use ~/.codex, as Codex does (#173)", async (t) => {
  const home = tempHome(t);
  const cwd = tempDir("ll-install-cwd-", t);
  const codexDir = join(home, ".codex");
  const files = ["AGENTS.md", "config.toml", "hooks.json"];
  const run = (...args: string[]) =>
    runNode([cliMainPath, ...args], { env: homeEnv(home, { CODEX_HOME: "", LOAD_LOCK_STATE_DIR: join(home, "state") }), cwd });

  let r = await run("install", "--harness", "codex");
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.deepEqual(readdirSync(cwd), [], "nothing in the current directory");
  assert.deepEqual(readdirSync(codexDir).sort(), files);

  r = await run("setup", "--json");
  assert.equal(r.code, 0, `setup failed: ${r.stderr}`);
  const { integrations } = JSON.parse(r.stdout).inventory.harnesses.find((h: any) => h.harness === "codex");
  assert.deepEqual([...new Set(integrations.map((i: any) => i.file))].sort(), files.map((name) => join(codexDir, name)));

  r = await run("uninstall", "--harness", "codex");
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(codexDir), "every file was ours alone");
});

// ------------------------------------------------------------------ cursor

test("cursor: project install/uninstall round-trip preserves user config", async (t) => {
  const home = tempHome(t);
  const proj = join(home, "proj");
  mkdirSync(proj, { recursive: true });
  const cursorDir = join(proj, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  // pre-existing user config that must survive untouched
  writeFileSync(
    join(cursorDir, "mcp.json"),
    JSON.stringify({ mcpServers: { fetch: { command: "uvx", args: ["mcp-server-fetch"] } } }, null, 2) + "\n",
  );
  writeFileSync(
    join(cursorDir, "hooks.json"),
    JSON.stringify(
      {
        version: 1,
        hooks: {
          stop: [{ type: "command", command: "/usr/local/bin/my-checker --staged" }],
          PreToolUse: [{ type: "command", command: "/usr/local/bin/guard" }],
        },
      },
      null,
      2,
    ) + "\n",
  );
  mkdirSync(join(cursorDir, "rules"), { recursive: true });
  writeFileSync(join(cursorDir, "rules", "user-rule.mdc"), "---\nalwaysApply: true\n---\n# User rule\n");

  const mcpFile = join(cursorDir, "mcp.json");
  const hooksFile = join(cursorDir, "hooks.json");
  const ruleFile = join(cursorDir, "rules", "load-lock.mdc");

  // -- install
  let r = await runCli(home, ["install", "--harness", "cursor", "--project", proj]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  // honest tier statement: wakeup yes, but contract-tested only
  assert.match(r.stdout, /stop-hook wakeup/i, "installer output must state the wakeup tier");
  assert.match(r.stdout, /not live-verified/i, "installer output must be honest about verification");

  const m = JSON.parse(readFileSync(mcpFile, "utf8"));
  assert.deepEqual(m.mcpServers.fetch, { command: "uvx", args: ["mcp-server-fetch"] }, "unrelated MCP server preserved");
  assert.deepEqual(m.mcpServers["load-lock"], { command: NODE, args: [mcpMain] }, "load-lock stdio entry with absolute paths");

  const h = JSON.parse(readFileSync(hooksFile, "utf8"));
  assert.equal(h.version, 1, "hooks v1 version preserved");
  assert.equal(h.hooks.stop.length, 2, "user's stop hook preserved, ours appended");
  assert.equal(h.hooks.stop[0].command, "/usr/local/bin/my-checker --staged", "user's stop hook untouched");
  assert.equal(h.hooks.stop[1].type, "command");
  assert.ok(h.hooks.stop[1].command.includes(shellQuote(cliMainPath)), "our stop hook invokes the load-lock CLI");
  assert.ok(h.hooks.stop[1].command.endsWith("hook cursor stop"), "our stop hook is the cursor stop handler");
  assert.ok(Array.isArray(h.hooks.PreToolUse) && h.hooks.PreToolUse.length === 1, "unrelated event untouched");

  const rule = readFileSync(ruleFile, "utf8");
  assert.ok(rule.startsWith("---\n"), ".mdc YAML frontmatter present");
  assert.ok(rule.includes("alwaysApply: true"), "Always-apply rule (plain .md is ignored by Cursor)");
  assert.ok(rule.includes("load-lock"), "rule teaches load-lock");
  assert.ok(existsSync(join(cursorDir, "rules", "user-rule.mdc")), "user rule untouched");

  // -- idempotent re-install: no duplicate hooks, no config damage
  r = await runCli(home, ["install", "--harness", "cursor", "--project", proj]);
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  assert.equal(JSON.parse(readFileSync(hooksFile, "utf8")).hooks.stop.length, 2, "re-install must not duplicate our hook");
  assert.deepEqual(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers["load-lock"], {
    command: NODE,
    args: [mcpMain],
  });

  // -- uninstall removes exactly our entries
  r = await runCli(home, ["uninstall", "--harness", "cursor", "--project", proj]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);

  const m2 = JSON.parse(readFileSync(mcpFile, "utf8"));
  assert.ok(!("load-lock" in m2.mcpServers), "our MCP key removed");
  assert.deepEqual(m2.mcpServers.fetch, { command: "uvx", args: ["mcp-server-fetch"] }, "user MCP untouched");

  const h2 = JSON.parse(readFileSync(hooksFile, "utf8"));
  assert.equal(h2.version, 1, "user's version key preserved");
  assert.equal(h2.hooks.stop.length, 1, "only the user's stop hook remains");
  assert.equal(h2.hooks.stop[0].command, "/usr/local/bin/my-checker --staged");
  assert.ok(Array.isArray(h2.hooks.PreToolUse) && h2.hooks.PreToolUse.length === 1, "unrelated event preserved");
  assert.ok(!existsSync(ruleFile), "our rule file removed");
  assert.ok(existsSync(join(cursorDir, "rules", "user-rule.mdc")), "user rule preserved");
  assert.ok(existsSync(cursorDir), "non-empty .cursor dir preserved");
});

test("cursor: bare project install creates all files; uninstall cleans them completely", async (t) => {
  const home = tempHome(t);
  const proj = join(home, "proj");
  mkdirSync(proj, { recursive: true });

  let r = await runCli(home, ["install", "--harness", "cursor", "--project", proj]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  const cursorDir = join(proj, ".cursor");
  const mcpFile = join(cursorDir, "mcp.json");
  const hooksFile = join(cursorDir, "hooks.json");
  const ruleFile = join(cursorDir, "rules", "load-lock.mdc");
  assert.ok(existsSync(mcpFile) && existsSync(hooksFile) && existsSync(ruleFile), "all three files created");
  const h = JSON.parse(readFileSync(hooksFile, "utf8"));
  assert.equal(h.version, 1, "hooks v1 version written");
  assert.ok(Array.isArray(h.hooks.stop) && h.hooks.stop.length === 1, "exactly one stop hook");
  assert.ok(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers["load-lock"], "server entry present");

  r = await runCli(home, ["uninstall", "--harness", "cursor", "--project", proj]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(ruleFile), "rule file removed");
  assert.ok(!existsSync(hooksFile), "hooks.json removed (nothing else was in it)");
  assert.ok(!existsSync(mcpFile), "mcp.json removed (nothing else was in it)");
  assert.ok(!existsSync(cursorDir), "empty .cursor dir pruned");
  assert.ok(existsSync(proj), "the project directory itself is never removed");
});

test("cursor: uninstall with nothing installed is a harmless no-op", async (t) => {
  const home = tempHome(t);
  const proj = join(home, "proj");
  mkdirSync(proj, { recursive: true });
  const r = await runCli(home, ["uninstall", "--harness", "cursor", "--project", proj]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(proj, ".cursor")), "no files created by uninstall");
});

// --------------------------------------------------------------------- omac

// The omac profile the installer must merge into without damaging it:
// entries in every known section plus an unknown field (a newer omac
// would accept it; we must preserve it untouched).
function omacUserProfile(home: string): string {
  return JSON.stringify(
    {
      workdir: { access: "readwrite" },
      network: { allow_domain: ["example.com"], allow_tcp_connect: [22] },
      filesystem: {
        allow: ["/data"],
        read: ["/docs"],
        write: ["/out"],
        allow_unix_dir: ["/tmp/other-socks"],
        deny: [".env"],
      },
      environment: { allow_vars: ["ANTHROPIC_API_KEY", "MY_*"] },
      someFutureField: { nested: true },
    },
    null,
    2,
  ) + "\n";
}

function omacProfilePath(home: string): string {
  return join(home, ".config", "omac", "sandbox-profiles", "default.json");
}

test("omac: install/uninstall round-trip on a populated profile; re-install is byte-identical", async (t) => {
  const home = tempHome(t);
  const xdg = join(home, ".config");
  const profileFile = omacProfilePath(home);
  mkdirSync(dirname(profileFile), { recursive: true });
  const before = omacUserProfile(home);
  writeFileSync(profileFile, before);
  const stateDir = join(home, "ll-state");
  const env = { XDG_CONFIG_HOME: xdg, LOAD_LOCK_STATE_DIR: stateDir, XDG_STATE_HOME: join(home, ".local", "state") };

  // -- install
  let r = await runCli(home, ["install", "--harness", "omac"], env);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.doesNotMatch(r.stdout, /verified/, "installer output lists steps, not how they were tested");
  assert.match(r.stdout, /LOAD_LOCK_\*/, "installer output must mention the LOAD_LOCK_* allow_vars entry");
  // issue #109: client-only is automatic inside omac; NO_SPAWN=1 is no longer a manual step
  assert.match(r.stdout, /client-only is automatic inside omac/, "installer output must say client-only is automatic");
  assert.match(r.stdout, /LOAD_LOCK_NO_SPAWN=0/, "installer output must name the explicit override");
  assert.doesNotMatch(r.stdout, /harness env[^\n]*LOAD_LOCK_NO_SPAWN=1/, "NO_SPAWN=1 must not be a required step any more");
  assert.match(r.stdout, /allow_unix_dir \+=/, "installer output must mention the socket grant");
  assert.match(r.stdout, /skipped filesystem\.read.*repo checkout/, "installer output must honestly note the skipped read grant (CLI runs from a repo checkout)");

  const p = JSON.parse(readFileSync(profileFile, "utf8"));
  // user entries preserved everywhere
  assert.deepEqual(p.workdir, { access: "readwrite" }, "user workdir section preserved");
  assert.deepEqual(p.network, { allow_domain: ["example.com"], allow_tcp_connect: [22] }, "user network section preserved");
  assert.deepEqual(p.filesystem.allow, ["/data"], "user filesystem.allow preserved");
  assert.deepEqual(p.filesystem.write, ["/out"], "user filesystem.write preserved");
  assert.deepEqual(p.filesystem.deny, [".env"], "user filesystem.deny preserved");
  assert.deepEqual(p.filesystem.read, ["/docs"], "read untouched — repo checkout needs no package-tree grant");
  assert.deepEqual(p.someFutureField, { nested: true }, "unknown (newer-omac) field preserved");
  // our grants, exactly once, alongside the user's
  assert.deepEqual(p.filesystem.allow_unix_dir, ["/tmp/other-socks", join(stateDir, "sandbox")], "only the sandbox socket's directory appended to allow_unix_dir");
  assert.deepEqual(p.environment.allow_vars, ["ANTHROPIC_API_KEY", "MY_*", "LOAD_LOCK_*"], "LOAD_LOCK_* appended to allow_vars");

  // -- idempotent re-install: the file is not rewritten at all
  const afterInstall = readFileSync(profileFile, "utf8");
  r = await runCli(home, ["install", "--harness", "omac"], env);
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  assert.equal(readFileSync(profileFile, "utf8"), afterInstall, "re-install must be byte-identical");
  assert.match(r.stdout, /already present.*nothing to do/, "re-install must say nothing was needed");

  // -- uninstall removes exactly our entries
  r = await runCli(home, ["uninstall", "--harness", "omac"], env);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  const u = JSON.parse(readFileSync(profileFile, "utf8"));
  assert.deepEqual(u.filesystem.allow_unix_dir, ["/tmp/other-socks"], "our grant removed, user entry kept");
  assert.ok(!u.filesystem.read.includes(stateDir), "no stray read grant");
  assert.deepEqual(u.filesystem.read, ["/docs"], "user read entry kept");
  assert.deepEqual(u.environment.allow_vars, ["ANTHROPIC_API_KEY", "MY_*"], "our env entry removed, user entries kept");
  assert.deepEqual(u.workdir, { access: "readwrite" }, "user sections untouched by uninstall");
  assert.deepEqual(u.someFutureField, { nested: true }, "unknown field untouched by uninstall");
});

test("omac: install on a missing profile creates a minimal valid one (XDG_STATE_HOME honored); uninstall cleans it", async (t) => {
  const home = tempHome(t);
  const xdg = join(home, ".config");
  const profileFile = omacProfilePath(home);
  const xdgState = join(home, ".local", "state");
  const env = { XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: xdgState };

  let r = await runCli(home, ["install", "--harness", "omac"], env);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.ok(existsSync(profileFile), "profile created");
  const p = JSON.parse(readFileSync(profileFile, "utf8"));
  // minimal valid profile: only known fields, no empty arrays, no read grant (repo checkout)
  assert.deepEqual(p, {
    environment: { allow_vars: ["LOAD_LOCK_*"] },
    filesystem: { allow_unix_dir: [join(xdgState, "load-lock", "sandbox")] },
  }, "created profile holds exactly our grants");
  // XDG_STATE_HOME honored: default state dir, not ~/.local/state off the real HOME
  assert.ok(p.filesystem.allow_unix_dir[0].startsWith(xdgState), "state dir derived from XDG_STATE_HOME");

  // idempotent re-install: byte-identical
  const bytes = readFileSync(profileFile, "utf8");
  r = await runCli(home, ["install", "--harness", "omac"], env);
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  assert.equal(readFileSync(profileFile, "utf8"), bytes, "re-install is byte-identical");

  // uninstall removes the file (nothing user-owned was ever in it) and prunes dirs
  r = await runCli(home, ["uninstall", "--harness", "omac"], env);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(profileFile), "our file removed");
  assert.ok(!existsSync(join(xdg, "omac")), "empty omac config tree pruned");
});

test("omac: a global-style install (package outside any repo) adds the package-tree read grant; uninstall removes it by shape", async (t) => {
  const home = tempHome(t);
  const xdg = join(home, ".config");
  const stateDir = join(home, "ll-state");
  const env = { XDG_CONFIG_HOME: xdg, LOAD_LOCK_STATE_DIR: stateDir, XDG_STATE_HOME: join(home, ".local", "state") };
  // simulate a global install: package tree under node_modules, outside any .git
  const pkgMock = join(home, "bun-mock", "install", "global", "node_modules", "@aron98", "load-lock");
  mkdirSync(dirname(pkgMock), { recursive: true });
  cpSync(join(HERE, ".."), join(pkgMock, "dist"), { recursive: true }); // dist/ from the worktree build
  const mockCli = join(pkgMock, "dist", "cli", "main.js");
  const profileFile = omacProfilePath(home);

  const runMock = (args: string[]) => runNode([mockCli, ...args], { env: homeEnv(home, env) });

  let r = await runMock(["install", "--harness", "omac"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.match(r.stdout, /filesystem\.read \+=/, "installer output must mention the package-tree read grant");
  const p = JSON.parse(readFileSync(profileFile, "utf8"));
  // the installer realpaths the package root (macOS: test directories are under the /tmp -> /private/tmp symlink)
  const pkgReal = realpathSync(pkgMock);
  assert.deepEqual(p.filesystem.read, [pkgReal], "read grant is the realpath of the package root");
  assert.deepEqual(p.filesystem.allow_unix_dir, [join(stateDir, "sandbox")], "socket directory granted too");

  // idempotent re-install from the global copy: byte-identical
  const bytes = readFileSync(profileFile, "utf8");
  r = await runMock(["install", "--harness", "omac"]);
  assert.equal(r.code, 0, `re-install failed: ${r.stderr}`);
  assert.equal(readFileSync(profileFile, "utf8"), bytes, "re-install is byte-identical");

  // uninstall from the WORKTREE CLI (a different location, readTree is null
  // there): the read entry still matches by its node_modules/@aron98/load-lock shape
  r = await runCli(home, ["uninstall", "--harness", "omac"], env);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(profileFile), "profile held only our grants — removed");
});

test("omac: re-install replaces a grant on the whole state dir; uninstall removes either", async (t) => {
  const home = tempHome(t);
  const profileFile = omacProfilePath(home);
  mkdirSync(dirname(profileFile), { recursive: true });
  const stateDir = join(home, "ll-state");
  const env = { XDG_CONFIG_HOME: join(home, ".config"), LOAD_LOCK_STATE_DIR: stateDir };
  const wide = { filesystem: { allow_unix_dir: [stateDir, "/tmp/other-socks"] }, environment: { allow_vars: ["LOAD_LOCK_*"] } };
  const unixDirs = () => JSON.parse(readFileSync(profileFile, "utf8")).filesystem.allow_unix_dir;

  writeFileSync(profileFile, JSON.stringify(wide));
  let r = await runCli(home, ["install", "--harness", "omac"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(unixDirs(), ["/tmp/other-socks", join(stateDir, "sandbox")]);
  assert.match(r.stdout, /allow_unix_dir -= /, "the replacement is reported");

  // Both present: the wide one still goes.
  writeFileSync(profileFile, JSON.stringify({ ...wide, filesystem: { allow_unix_dir: [stateDir, join(stateDir, "sandbox")] } }));
  r = await runCli(home, ["install", "--harness", "omac"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(unixDirs(), [join(stateDir, "sandbox")]);

  writeFileSync(profileFile, JSON.stringify({ filesystem: { allow_unix_dir: [stateDir, "/tmp/other-socks", join(stateDir, "sandbox")] } }));
  r = await runCli(home, ["uninstall", "--harness", "omac"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(unixDirs(), ["/tmp/other-socks"]);
});

test("omac: uninstall with nothing installed is a harmless no-op", async (t) => {
  const home = tempHome(t);
  const r = await runCli(home, ["uninstall", "--harness", "omac"], { XDG_CONFIG_HOME: join(home, ".config"), LOAD_LOCK_STATE_DIR: join(home, "ll-state") });
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.ok(!existsSync(join(home, ".config", "omac")), "no files created by uninstall");
});

test("omac: install refuses to touch a broken or misshapen profile", async (t) => {
  const home = tempHome(t);
  const xdg = join(home, ".config");
  const profileFile = omacProfilePath(home);
  mkdirSync(dirname(profileFile), { recursive: true });
  const env = { XDG_CONFIG_HOME: xdg, LOAD_LOCK_STATE_DIR: join(home, "ll-state") };

  // (a) invalid JSON
  const broken = "{ not json";
  writeFileSync(profileFile, broken);
  let r = await runCli(home, ["install", "--harness", "omac"], env);
  assert.notEqual(r.code, 0, "install must refuse invalid JSON");
  assert.match(r.stderr + r.stdout, /not valid JSON|refus/i, "error must explain the refusal");
  assert.equal(readFileSync(profileFile, "utf8"), broken, "file untouched on refusal");

  // (b) allow_vars present but not an array of strings
  const misshapen = JSON.stringify({ environment: { allow_vars: "PATH" } }, null, 2) + "\n";
  writeFileSync(profileFile, misshapen);
  r = await runCli(home, ["install", "--harness", "omac"], env);
  assert.notEqual(r.code, 0, "install must refuse a non-array allow_vars");
  assert.match(r.stderr + r.stdout, /allow_vars.*not an array/i, "error must name the offending field");
  assert.equal(readFileSync(profileFile, "utf8"), misshapen, "file untouched on refusal");

  // uninstall also refuses (never "fixes" the file by overwriting it) on invalid JSON
  writeFileSync(profileFile, broken);
  r = await runCli(home, ["uninstall", "--harness", "omac"], env);
  assert.notEqual(r.code, 0, "uninstall must refuse invalid JSON too");
  assert.equal(readFileSync(profileFile, "utf8"), broken, "file untouched on refusal");

  // on a merely misshapen value (valid JSON, allow_vars not an array) uninstall
  // is a graceful no-op: it never wrote that value, so it leaves it alone
  writeFileSync(profileFile, misshapen);
  r = await runCli(home, ["uninstall", "--harness", "omac"], env);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.equal(readFileSync(profileFile, "utf8"), misshapen, "file untouched by uninstall");
});

test("stableNodePath: prefers a PATH symlink to the same binary over a versioned path", (t) => {
  const dir = tempDir("ll-node-", t);
  const versioned = join(dir, "Cellar", "node", "26.7.0", "bin", "node");
  mkdirSync(dirname(versioned), { recursive: true });
  writeFileSync(versioned, "");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(versioned, join(bin, "node"));
  const other = join(dir, "other");
  mkdirSync(other);
  writeFileSync(join(dir, "elsewhere"), "");
  symlinkSync(join(dir, "elsewhere"), join(other, "node"));

  assert.equal(stableNodePath(versioned, [other, bin].join(":")), join(bin, "node"), "the symlink that resolves to execPath");
  assert.equal(stableNodePath(versioned, other), versioned, "a symlink to another binary is not used");
  assert.equal(stableNodePath(versioned, "relative/bin"), versioned, "relative PATH entries are ignored");
  assert.equal(stableNodePath(join(dir, "missing"), bin), join(dir, "missing"), "unresolvable execPath is kept");
});

// ------------------------------------------------------------- opencode (#110)

const REPO_ROOT = resolve(HERE, "..", "..");
const PKG_VERSION: string = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;

async function doctorOpenCode(home: string): Promise<{ plugins: any[]; warnings: string[] }> {
  const state = join(home, "st");
  const r = await runCli(home, ["doctor", "--json"], {
    LOAD_LOCK_STATE_DIR: state,
    LOAD_LOCK_SOCKET: join(state, "d.sock"),
    LOAD_LOCK_NO_SPAWN: "1",
  });
  assert.equal(r.code, 69, `no daemon runs: ${r.stderr}`);
  const rep = JSON.parse(r.stdout);
  return { plugins: rep.opencodePlugins, warnings: rep.warnings };
}

test("opencode: default install registers this copy's path; --pin version/none switch in place; uninstall restores the config", async (t) => {
  const home = tempHome(t);
  const ocDir = join(home, ".config", "opencode");
  mkdirSync(ocDir, { recursive: true });
  const cfgFile = join(ocDir, "opencode.json");
  const original = {
    $schema: "https://opencode.ai/config.json",
    plugin: ["@aron98/load-lock@1.5.0"], // the 1.x key: not ours to touch
    plugins: ["some-other-plugin@latest", ["/opt/my-theme", { a: 1 }], "/opt/not-load-lock"],
    model: "x/y",
  };
  writeFileSync(cfgFile, JSON.stringify(original, null, 2) + "\n");
  const ours = (c: any) => c.plugins.filter((p: unknown) => p === REPO_ROOT || (typeof p === "string" && p.startsWith("@aron98/load-lock")));

  // -- default: the installing copy's absolute package root
  let r = await runCli(home, ["install", "--harness", "opencode"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.match(r.stdout, /--pin path/);
  let c = JSON.parse(readFileSync(cfgFile, "utf8"));
  assert.deepEqual(ours(c), [REPO_ROOT]);
  assert.deepEqual(c.plugins.slice(0, 3), original.plugins, "foreign entries preserved in order");
  assert.deepEqual(c.plugin, original.plugin, "the `plugin` key is left alone");
  assert.equal(c.model, "x/y");
  let d = await doctorOpenCode(home);
  assert.deepEqual(
    d.plugins.filter((p) => p.owner === "installer").map((p) => [p.entry, p.version, p.stale]),
    [[`plugins: local copy ${REPO_ROOT}`, PKG_VERSION, false]],
  );
  assert.ok(!d.warnings.some((w) => /^OpenCode: plugins/.test(w)), d.warnings.join("\n"));

  // re-install never duplicates
  r = await runCli(home, ["install", "--harness", "opencode"]);
  assert.equal(r.code, 0);
  assert.deepEqual(ours(JSON.parse(readFileSync(cfgFile, "utf8"))), [REPO_ROOT]);

  // -- --pin version replaces the path entry
  r = await runCli(home, ["install", "--harness", "opencode", "--pin", "version"]);
  assert.equal(r.code, 0, `pin version failed: ${r.stderr}`);
  assert.match(r.stdout, new RegExp(`replaced ${JSON.stringify(JSON.stringify(REPO_ROOT)).slice(1, -1)}`));
  c = JSON.parse(readFileSync(cfgFile, "utf8"));
  assert.deepEqual(ours(c), [`@aron98/load-lock@${PKG_VERSION}`]);
  d = await doctorOpenCode(home);
  assert.ok(d.plugins.some((p) => p.owner === "installer" && p.version === PKG_VERSION));

  // -- --pin none: the bare name (OpenCode follows latest)
  r = await runCli(home, ["install", "--harness", "opencode", "--pin", "none"]);
  assert.equal(r.code, 0, `pin none failed: ${r.stderr}`);
  assert.deepEqual(ours(JSON.parse(readFileSync(cfgFile, "utf8"))), ["@aron98/load-lock"]);

  // -- uninstall: back to the original config
  r = await runCli(home, ["uninstall", "--harness", "opencode"]);
  assert.equal(r.code, 0, `uninstall failed: ${r.stderr}`);
  assert.deepEqual(JSON.parse(readFileSync(cfgFile, "utf8")), original);
});

test("opencode: install migrates the legacy stub and old shapes; uninstall removes each pin shape, a stale path too", async (t) => {
  const home = tempHome(t);
  const ocDir = join(home, ".config", "opencode");
  const stub = join(ocDir, "plugins", "load-lock");
  mkdirSync(stub, { recursive: true });
  const cfgFile = join(ocDir, "opencode.json");
  const gone = join(home, "old-prefix", "lib", "node_modules", "@aron98", "load-lock");
  writeFileSync(cfgFile, JSON.stringify({ plugins: [stub, "@aron98/load-lock", "@aron98/load-lock@1.6.0", gone, "@aron98/load-lock@^1"] }) + "\n");

  // doctor flags the stale path entry and the older pin
  let d = await doctorOpenCode(home);
  assert.ok(d.warnings.some((w) => w.includes(`missing copy ${gone}`)), d.warnings.join("\n"));
  assert.ok(d.warnings.some((w) => /loads load-lock v1\.6\.0/.test(w)), d.warnings.join("\n"));

  let r = await runCli(home, ["install", "--harness", "opencode"]);
  assert.equal(r.code, 0, `install failed: ${r.stderr}`);
  assert.ok(!existsSync(stub), "legacy stub dir removed");
  let c = JSON.parse(readFileSync(cfgFile, "utf8"));
  // a range is a user's own choice: kept (setup reports the duplicate)
  assert.deepEqual(c.plugins, ["@aron98/load-lock@^1", REPO_ROOT]);

  r = await runCli(home, ["uninstall", "--harness", "opencode"]);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(readFileSync(cfgFile, "utf8")).plugins, ["@aron98/load-lock@^1"]);

  // each shape install writes is removed by uninstall
  for (const entry of [REPO_ROOT, `@aron98/load-lock@${PKG_VERSION}`, "@aron98/load-lock", gone]) {
    writeFileSync(cfgFile, JSON.stringify({ plugins: ["keep-me", entry] }) + "\n");
    r = await runCli(home, ["uninstall", "--harness", "opencode"]);
    assert.equal(r.code, 0);
    assert.deepEqual(JSON.parse(readFileSync(cfgFile, "utf8")).plugins, ["keep-me"], `uninstall removes ${entry}`);
  }
});

test("opencode: a bad --pin is refused without writing anything", async (t) => {
  const home = tempHome(t);
  const r = await runCli(home, ["install", "--harness", "opencode", "--pin", "latest"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--pin must be path, version or none/);
  assert.ok(!existsSync(join(home, ".config", "opencode", "opencode.json")));
});

test("opencodeCacheRoot: XDG_CACHE_HOME, else ~/.cache, on every platform (issue #115)", () => {
  // OpenCode 1.x (xdg-basedir) and 2.x (bundled Global) both resolve it so.
  assert.equal(opencodeCacheRoot("darwin", { HOME: "/Users/u" }), "/Users/u/.cache");
  assert.equal(opencodeCacheRoot("linux", { HOME: "/home/u" }), "/home/u/.cache");
  assert.equal(opencodeCacheRoot("win32", { USERPROFILE: "/c/u", LOCALAPPDATA: "/c/u/AppData/Local" }), join("/c/u", ".cache"));
  assert.equal(opencodeCacheRoot("darwin", { HOME: "/Users/u", XDG_CACHE_HOME: "/x" }), "/x");
  assert.equal(opencodeCacheRoot("darwin", { HOME: "/Users/u", XDG_CACHE_HOME: "" }), "/Users/u/.cache");
  assert.equal(opencodeCacheDir("darwin", { HOME: "/Users/u" }), "/Users/u/.cache/opencode");
});

test("a cache copy is told by its resolved path under a home that is a link, and the reverse (#200)", { skip: process.platform === "win32" }, (t) => {
  const real = realpathSync(tempDir("ll-linked-", t));
  const linked = join(real, "link");
  const inCaches = [join(".npm", "_npx", "abc"), join(".cache", "opencode")].map((dir) => join(dir, "node_modules", "@aron98", "load-lock"));
  for (const dir of [...inCaches, "elsewhere"]) mkdirSync(join(real, "home", dir), { recursive: true });
  symlinkSync("home", linked);
  for (const [copies, home] of [[join(real, "home"), linked], [linked, join(real, "home")]]) {
    for (const dir of inCaches) assert.equal(inPrunableCache(join(copies, dir), "linux", { HOME: home }), true, `${dir} of ${copies}`);
    assert.equal(inPrunableCache(join(copies, "elsewhere"), "linux", { HOME: home }), false);
  }
});

test("opencode: a copy in the npx or opencode cache defaults to its version, not its path", () => {
  const env = { HOME: "/h", npm_config_cache: "/h/.npm", XDG_CACHE_HOME: "/h/xdg" };
  assert.equal(inPrunableCache("/h/.npm/_npx/abc/node_modules/@aron98/load-lock", "linux", env), true);
  assert.equal(inPrunableCache("/h/xdg/opencode/npm/@aron98/load-lock@latest/1/node_modules/@aron98/load-lock", "linux", env), true);
  // Without XDG_CACHE_HOME, opencode's cache is ~/.cache/opencode on every platform (issue #115).
  const noXdg = { HOME: "/h", npm_config_cache: "/h/.npm" };
  for (const platform of ["linux", "darwin"] as const) {
    assert.equal(inPrunableCache("/h/.cache/opencode/npm/@aron98/load-lock@latest/1/node_modules/@aron98/load-lock", platform, noXdg), true);
    assert.equal(inPrunableCache("/h/Library/Caches/opencode/npm/@aron98/load-lock@latest/1/node_modules/@aron98/load-lock", platform, noXdg), false);
  }
  assert.equal(inPrunableCache("/usr/local/lib/node_modules/@aron98/load-lock", "linux", env), false);
  assert.equal(inPrunableCache("/h/.npm-global/lib/node_modules/@aron98/load-lock", "linux", env), false);
  assert.equal(openCodeEntry("path", REPO_ROOT), REPO_ROOT);
  assert.equal(openCodeEntry("version", REPO_ROOT), `@aron98/load-lock@${PKG_VERSION}`);
  assert.equal(openCodeEntry("none", REPO_ROOT), "@aron98/load-lock");
});

// ------------------------------------- config files the user owns (#2)

/** Every JSON file each harness's installer rewrites, relative to a root used as both HOME and project. */
const JSON_CONFIGS: [harness: string, file: string][] = [
  ["claude-code", ".claude.json"],
  ["claude-code", ".claude/settings.json"],
  ["opencode", ".config/opencode/opencode.json"],
  ["codex", ".codex/hooks.json"],
  ["gemini-cli", ".gemini/settings.json"],
  ["copilot-cli", ".copilot/mcp-config.json"],
  ["cline", ".cline/data/settings/cline_mcp_settings.json"],
  ["roo-code", ".roo/mcp.json"],
  ["roo-code", ".config/Code/User/globalStorage/roocode.roo-cline/settings/mcp_settings.json"],
  ["cursor", ".cursor/mcp.json"],
  ["cursor", ".cursor/hooks.json"],
  ["omac", ".config/omac/sandbox-profiles/default.json"],
];

function configEnv(home: string): Record<string, string> {
  return {
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: join(home, ".codex"),
    CLINE_MCP_SETTINGS_PATH: "",
    LOAD_LOCK_STATE_DIR: join(home, "ll-state"),
  };
}

function tree(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).filter((f) => !statSync(join(dir, f)).isDirectory()).sort();
}

for (const [harness, rel] of JSON_CONFIGS) {
  if (process.platform === "darwin" && rel.includes("globalStorage")) continue;

  test(`${harness}: an invalid ${rel} is refused by install and uninstall, byte for byte (#2)`, async (t) => {
    const home = tempHome(t);
    const file = join(home, rel);
    mkdirSync(dirname(file), { recursive: true });
    const broken = '{\n  // mine\n  "theme": "dark",\n}\n';
    writeFileSync(file, broken);
    for (const cmd of ["install", "uninstall"]) {
      const r = await runCli(home, [cmd, "--harness", harness, "--project", home], configEnv(home));
      assert.equal(r.code, cmd === "uninstall" && rel === ".claude.json" ? 0 : 65, `${cmd}: ${r.stdout}${r.stderr}`);
      const output = r.stdout + r.stderr;
      assert.ok(output.includes(file), `${cmd} names the file: ${output}`);
      assert.match(output, /not valid JSON \(.+\)/, `${cmd} gives the parse error`);
      if (cmd === "install") assert.match(output, /by hand:\n\{[^]*(load-lock|LOAD_LOCK_|dist\/cli|plugins)/, "install gives the entry");
      assert.doesNotMatch(output, /\n\s+at /, `${cmd} prints no stack trace`);
      assert.equal(readFileSync(file, "utf8"), broken, `${cmd} leaves the bytes alone`);
      assert.deepEqual(tree(home), [rel], `${cmd} writes no other file`);
    }
  });

  test(`${harness}: a symlinked 0600 ${rel} keeps its link and mode (#2)`, async (t) => {
    const home = tempHome(t);
    const file = join(home, rel);
    const real = join(home, "dotfiles", "config.json");
    mkdirSync(dirname(file), { recursive: true });
    mkdirSync(dirname(real), { recursive: true });
    writeFileSync(real, "{}\n");
    chmodSync(real, 0o600);
    symlinkSync(real, file);
    const r = await runCli(home, ["install", "--harness", harness, "--project", home], configEnv(home));
    assert.equal(r.code, 0, r.stderr);
    assert.ok(lstatSync(file).isSymbolicLink(), "still a symlink");
    assert.equal(realpathSync(file), realpathSync(real), "to the same file");
    assert.notEqual(readFileSync(real, "utf8"), "{}\n", "written through the link");
    assert.equal(statSync(real).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dirname(real)), ["config.json"], "no temp file left");

    const u = await runCli(home, ["uninstall", "--harness", harness, "--project", home], configEnv(home));
    assert.equal(u.code, 0, u.stderr);
    assert.ok(lstatSync(file).isSymbolicLink(), "uninstall keeps the link");
    assert.doesNotMatch(readFileSync(real, "utf8"), /load-lock|LOAD_LOCK|dist\/(cli|mcp)/, "and removes our entries from its target");
    assert.equal(statSync(real).mode & 0o777, 0o600);
  });
}

test("install: the refusal of a config with comments gives the entry to add by hand (#2)", async (t) => {
  const home = tempHome(t);
  const file = join(home, ".gemini", "settings.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{} // mine\n');
  const r = await runCli(home, ["install", "--harness", "gemini-cli"]);
  const entry = JSON.parse(r.stderr.slice(r.stderr.indexOf("by hand:") + "by hand:".length));
  assert.deepEqual(entry, { mcpServers: { "load-lock": { command: NODE, args: [mcpMain] } } });
});

test("uninstall: one invalid config doesn't keep the rest of the wiring (#2)", async (t) => {
  const home = tempHome(t);
  const env = configEnv(home);
  assert.equal((await runCli(home, ["install", "--harness", "claude-code"], env)).code, 0);
  const file = join(home, ".claude.json");
  writeFileSync(file, readFileSync(file, "utf8") + "trailing");
  const before = readFileSync(file, "utf8");
  const r = await runCli(home, ["uninstall", "--harness", "claude-code"], env);
  assert.notEqual(r.code, 0);
  assert.ok(r.stdout.includes(file), r.stdout);
  assert.equal(readFileSync(file, "utf8"), before);
  assert.ok(!existsSync(join(home, ".claude", "settings.json")), "hooks removed");
  assert.ok(!existsSync(join(home, ".claude", "CLAUDE.md")), "section removed");
});

test("readJsonConfig: absent or empty is undefined; anything unusable throws and names the file (#2)", (t) => {
  const dir = tempHome(t);
  const file = join(dir, "c.json");
  assert.equal(readJsonConfig(file), undefined);
  writeFileSync(file, " \n");
  assert.equal(readJsonConfig(file), undefined);
  writeFileSync(file, '{"a":1}');
  assert.deepEqual(readJsonConfig(file), { a: 1 });
  for (const bad of ["[]", "null", '"x"', "{", Buffer.from([0x22, 0xff, 0x22])]) {
    writeFileSync(file, bad);
    assert.throws(() => readJsonConfig(file), (e: Error) => e.message.includes(file), String(bad));
  }
  assert.throws(() => readJsonConfig(dir), /cannot be read/, "a read error is not an absent file");
});

test("writeFileAtomic: follows a dangling or relative symlink; a new file gets the default mode (#2)", (t) => {
  const dir = tempHome(t);
  mkdirSync(join(dir, "real"));
  const link = join(dir, "link");
  symlinkSync(join("real", "target"), link);
  writeFileAtomic(link, "a");
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readFileSync(join(dir, "real", "target"), "utf8"), "a");
  const plain = join(dir, "plain");
  writeFileSync(plain, "");
  assert.equal(statSync(link).mode, statSync(plain).mode);
  writeFileAtomic(link, "b");
  assert.equal(readFileSync(join(dir, "real", "target"), "utf8"), "b");
});

test("markdown and TOML edits go through a temp file and a rename (#2)", async (t) => {
  const home = tempHome(t);
  const env = configEnv(home);
  const codex = join(home, ".codex");
  const md = join(codex, "AGENTS.md");
  const toml = join(codex, "config.toml");
  mkdirSync(codex);
  writeFileSync(md, "# Mine\n");
  writeFileSync(toml, 'model = "o3"\n');
  chmodSync(md, 0o640);
  chmodSync(toml, 0o600);
  const inodes = () => [md, toml].map((f) => statSync(f, { bigint: true }).ino);
  for (const cmd of ["install", "uninstall"]) {
    const before = inodes();
    const r = await runCli(home, [cmd, "--harness", "codex"], env);
    assert.equal(r.code, 0, r.stderr);
    const after = inodes();
    before.forEach((ino, i) => assert.notEqual(after[i], ino, `${cmd} replaces the file instead of writing in place`));
    assert.equal(statSync(md).mode & 0o777, 0o640);
    assert.equal(statSync(toml).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(codex).filter((f) => f.includes("tmp")), []);
  }
  assert.equal(readFileSync(md, "utf8"), "# Mine\n");
  assert.equal(readFileSync(toml, "utf8"), 'model = "o3"\n');
});

test("a failed write leaves the file whole and no temp file (#2)", { skip: process.getuid?.() === 0 }, (t) => {
  const dir = tempHome(t);
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "# Mine\n");
  chmodSync(dir, 0o500);
  try {
    assert.throws(() => mdSection(file, `${MARKER_BEGIN}\n${MARKER_END}\n`), (e: Error) => e.message.startsWith(`${file} cannot be replaced (`));
    assert.equal(readFileSync(file, "utf8"), "# Mine\n");
    assert.deepEqual(readdirSync(dir), ["AGENTS.md"]);
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("goose: uninstall keeps symlinked files and empties their targets (#2)", async (t) => {
  const home = tempHome(t);
  const env = configEnv(home);
  const dir = join(home, ".config", "goose");
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(home, "dotfiles"));
  const files = ["config.yaml", ".goosehints"].map((n) => ({ link: join(dir, n), real: join(home, "dotfiles", n) }));
  for (const f of files) {
    writeFileSync(f.real, "");
    symlinkSync(f.real, f.link);
  }
  for (const cmd of ["install", "uninstall"]) {
    const r = await runCli(home, [cmd, "--harness", "goose"], env);
    assert.equal(r.code, 0, r.stderr);
    for (const f of files) {
      assert.ok(lstatSync(f.link).isSymbolicLink(), `${cmd} keeps ${f.link}`);
      assert.equal(readFileSync(f.real, "utf8").includes("load-lock"), cmd === "install", `${cmd}: ${f.real}`);
    }
  }
});

test("writeFileAtomic: a read-only file is refused (#2)", { skip: process.getuid?.() === 0 }, (t) => {
  const dir = tempHome(t);
  const file = join(dir, "AGENTS.md");
  writeFileSync(file, "# Mine\n");
  chmodSync(file, 0o444);
  assert.throws(() => writeFileAtomic(file, "x"), /AGENTS\.md is read-only/);
  assert.equal(readFileSync(file, "utf8"), "# Mine\n");
});

for (const [harness, rel, text] of [
  ["gemini-cli", ".gemini/settings.json", '{"mcpServers": []}'],
  ["cline", ".cline/data/settings/cline_mcp_settings.json", '{"mcpServers": "x"}'],
  ["claude-code", ".claude/settings.json", '{"hooks": {"Stop": {"mine": 1}}}'],
  ["codex", ".codex/hooks.json", '{"hooks": []}'],
  ["opencode", ".config/opencode/opencode.json", '{"plugins": "my-plugin"}'],
  ["cursor", ".cursor/hooks.json", '{"hooks": {"stop": {}}}'],
  ["omac", ".config/omac/sandbox-profiles/default.json", '{"environment": {"allow_vars": [1]}}'],
  ["goose", ".config/goose/config.yaml", "extensions: {developer: 1}\n"],
]) {
  test(`${harness}: a section of another type is refused, not overwritten: ${text} (#2)`, async (t) => {
    const home = tempHome(t);
    const file = join(home, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    const r = await runCli(home, ["install", "--harness", harness, "--project", home], configEnv(home));
    assert.equal(r.code, 65, r.stdout + r.stderr);
    assert.ok(r.stderr.includes(file), r.stderr);
    assert.match(r.stderr, /by hand:\n[^]*(load-lock|LOAD_LOCK_|dist\/cli|plugins)/, "with the entry to add");
    assert.equal(readFileSync(file, "utf8"), text);
    assert.deepEqual(tree(home), [rel]);
  });
}

test("cursor: uninstall gets past a null mcpServers (#2)", async (t) => {
  const home = tempHome(t);
  const env = configEnv(home);
  assert.equal((await runCli(home, ["install", "--harness", "cursor", "--project", home], env)).code, 0);
  writeFileSync(join(home, ".cursor", "mcp.json"), '{"mcpServers": null}');
  const r = await runCli(home, ["uninstall", "--harness", "cursor", "--project", home], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(tree(home), [".cursor/mcp.json"]);
});

for (const [harness, rel, entry] of [
  ["codex", ".codex/config.toml", "[mcp_servers.load-lock]"],
  ["goose", ".config/goose/config.yaml", "  load-lock:"],
]) {
  test(`${harness}: a ${rel} that is not UTF-8 is refused with the entry to add (#2)`, async (t) => {
    const home = tempHome(t);
    const file = join(home, rel);
    mkdirSync(dirname(file), { recursive: true });
    const bytes = Buffer.from([0x23, 0xff, 0x0a]);
    writeFileSync(file, bytes);
    const r = await runCli(home, ["install", "--harness", harness], configEnv(home));
    assert.equal(r.code, 65, r.stdout + r.stderr);
    assert.ok(r.stderr.includes(`${file} is not valid UTF-8`) && r.stderr.includes(entry), r.stderr);
    assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(tree(home), [rel]);
  });
}

test("readJsonConfig: the error doesn't quote the config's content (#2)", (t) => {
  const dir = tempHome(t);
  const file = join(dir, "c.json");
  for (const text of ['{\n  "K": sk-abcdef123456\n}', '{"a": "sk-abcdef" "b"}', '{"K": "sk-abcdef', "sk-abcdef"]) {
    writeFileSync(file, text);
    assert.throws(() => readJsonConfig(file), (e: Error) => /not valid JSON \(.+\)/.test(e.message) && !e.message.includes("sk-"), text);
  }
});

/** Each harness, a file its install writes last or late, and what an uninstall must still remove. */
const LATE_FILES: [harness: string, rel: string][] = [
  ["claude-code", ".claude/settings.json"],
  ["claude-code", ".claude/CLAUDE.md"],
  ["claude-code", ".claude/skills/load-lock/SKILL.md"],
  ["codex", ".codex/config.toml"],
  ["codex", ".codex/AGENTS.md"],
  ["gemini-cli", ".gemini/GEMINI.md"],
  ["copilot-cli", ".copilot/copilot-instructions.md"],
  ["cline", ".cline/rules/load-lock.md"],
  ["roo-code", ".roo/rules/load-lock.md"],
  ["goose", ".config/goose/config.yaml"],
  ["goose", ".config/goose/.goosehints"],
  ["cursor", ".cursor/hooks.json"],
  ["cursor", ".cursor/rules/load-lock.mdc"],
];

for (const [harness, rel] of LATE_FILES) {
  test(`${harness}: a read-only ${rel} is refused before anything is written (#2)`, notRoot, async (t) => {
    const home = tempHome(t);
    const file = join(home, rel);
    mkdirSync(dirname(file), { recursive: true });
    const text = rel.endsWith(".json") ? '{"mine": 1}' : "# mine\n";
    writeFileSync(file, text);
    chmodSync(file, 0o444);
    const r = await runCli(home, ["install", "--harness", harness, "--project", home], configEnv(home));
    assert.equal(r.code, 65, r.stdout + r.stderr);
    assert.ok(r.stderr.includes(`${file} is read-only`), r.stderr);
    assert.equal(readFileSync(file, "utf8"), text);
    assert.deepEqual(tree(home), [rel]);
  });
}

test("an unreadable instructions file is refused before anything is written (#2)", notRoot, async (t) => {
  const home = tempHome(t);
  const file = join(home, ".codex", "AGENTS.md");
  mkdirSync(dirname(file));
  writeFileSync(file, "# mine\n");
  chmodSync(file, 0o000);
  const r = await runCli(home, ["install", "--harness", "codex"], configEnv(home));
  assert.equal(r.code, 65, r.stdout + r.stderr);
  assert.ok(r.stderr.includes(`${file} cannot be read`), r.stderr);
  assert.deepEqual(tree(home), [".codex/AGENTS.md"]);
});

test("a file in a directory that cannot be written is refused before anything is written (#2)", notRoot, async (t) => {
  const home = tempHome(t);
  const dir = join(home, ".claude");
  mkdirSync(dir);
  writeFileSync(join(dir, "CLAUDE.md"), "# mine\n");
  chmodSync(dir, 0o500);
  const r = await runCli(home, ["install", "--harness", "claude-code"], configEnv(home));
  chmodSync(dir, 0o700);
  assert.equal(r.code, 65, r.stdout + r.stderr);
  assert.match(r.stderr, /cannot be replaced \(.*\.claude is not writable\)/);
  assert.deepEqual(tree(home), [".claude/CLAUDE.md"]);
});

test("a read-only file that needs no change does not stop an install (#2)", notRoot, async (t) => {
  const home = tempHome(t);
  const env = configEnv(home);
  for (const harness of ["codex", "claude-code", "cline", "roo-code", "cursor", "goose", "omac"]) {
    const cmd = ["install", "--harness", harness, "--project", home];
    assert.equal((await runCli(home, cmd, env)).code, 0);
    for (const f of tree(home)) chmodSync(join(home, f), 0o444);
    const r = await runCli(home, cmd, env);
    assert.equal(r.code, 0, `${harness}: ${r.stderr}`);
  }
});

for (const [harness, rel, rest] of [
  ["claude-code", ".claude/settings.json", [".claude.json", ".claude/CLAUDE.md"]],
  ["claude-code", ".claude/CLAUDE.md", [".claude.json"]],
  ["codex", ".codex/hooks.json", [".codex/config.toml", ".codex/AGENTS.md"]],
  ["codex", ".codex/config.toml", [".codex/AGENTS.md"]],
  ["gemini-cli", ".gemini/settings.json", [".gemini/GEMINI.md"]],
  ["cline", ".cline/data/settings/cline_mcp_settings.json", [".cline/rules/load-lock.md"]],
  ["goose", ".config/goose/config.yaml", [".config/goose/.goosehints"]],
  ["cursor", ".cursor/mcp.json", [".cursor/hooks.json", ".cursor/rules/load-lock.mdc"]],
  ["cursor", ".cursor/hooks.json", [".cursor/mcp.json", ".cursor/rules/load-lock.mdc"]],
  ["omac", ".config/omac/sandbox-profiles/default.json", []],
] as [string, string, string[]][]) {
  test(`${harness}: uninstall leaves a read-only ${rel}, removes the rest and says so (#2)`, notRoot, async (t) => {
    const home = tempHome(t);
    const env = configEnv(home);
    const file = join(home, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rel.endsWith(".json") ? (harness === "omac" ? '{"workdir": {}}' : '{"mine": 1}') : rel.endsWith(".yaml") ? "mine: 1\n" : "# mine\n");
    assert.equal((await runCli(home, ["install", "--harness", harness, "--project", home], env)).code, 0);
    chmodSync(file, 0o444);
    const before = readFileSync(file, "utf8");
    const r = await runCli(home, ["uninstall", "--harness", harness, "--project", home], env);
    assert.equal(r.code, 65, r.stdout + r.stderr);
    assert.ok(r.stdout.includes("is incomplete") && r.stdout.includes(`${file} is read-only`), r.stdout + r.stderr);
    assert.equal(readFileSync(file, "utf8"), before);
    for (const f of rest) {
      const p = join(home, f);
      assert.ok(!existsSync(p) || !/load-lock|dist\/(cli|mcp)/.test(readFileSync(p, "utf8")), `${f} is cleaned`);
    }
  });
}

test("claude-code: with the plugin enabled, a read-only file stops the cleanup before it starts (#2)", notRoot, async (t) => {
  const home = tempHome(t);
  const env = configEnv(home);
  assert.equal((await runCli(home, ["install", "--harness", "claude-code"], env)).code, 0);
  enablePlugin(home, true);
  const md = join(home, ".claude", "CLAUDE.md");
  chmodSync(md, 0o444);
  const before = readFileSync(join(home, ".claude.json"), "utf8");
  const r = await runCli(home, ["install", "--harness", "claude-code"], env);
  assert.equal(r.code, 65, r.stdout + r.stderr);
  assert.ok(r.stderr.includes(`${md} is read-only`), r.stderr);
  assert.equal(readFileSync(join(home, ".claude.json"), "utf8"), before);
});

test("a file whose directory cannot be created is refused before anything is written (#2)", async (t) => {
  for (const block of [(p: string) => symlinkSync("nowhere", p), (p: string) => writeFileSync(p, "")]) {
    const home = tempHome(t);
    mkdirSync(join(home, ".cursor"));
    const rules = join(home, ".cursor", "rules");
    block(rules);
    const r = await runCli(home, ["install", "--harness", "cursor", "--project", home], configEnv(home));
    assert.equal(r.code, 65, r.stdout + r.stderr);
    assert.ok(r.stderr.includes(`${join(rules, "load-lock.mdc")} cannot be written (`), r.stderr);
    assert.deepEqual(readdirSync(join(home, ".cursor")), ["rules"]);
  }
});

test("uninstall: a file it cannot delete is left, the rest is removed, both are listed (#2)", notRoot, async (t) => {
  for (const [harness, dir] of [
    ["cline", ".cline/rules"],
    ["roo-code", ".roo/rules"],
    ["cursor", ".cursor/rules"],
    ["claude-code", ".claude/skills/load-lock"],
  ]) {
    const home = tempHome(t);
    const env = configEnv(home);
    assert.equal((await runCli(home, ["install", "--harness", harness, "--project", home], env)).code, 0);
    chmodSync(join(home, dir), 0o500);
    const r = await runCli(home, ["uninstall", "--harness", harness, "--project", home], env);
    chmodSync(join(home, dir), 0o700);
    assert.equal(r.code, 65, r.stdout + r.stderr);
    assert.match(r.stdout, /- removed /, harness);
    assert.ok(r.stdout.includes(join(home, dir)) && r.stdout.includes("cannot be removed ("), r.stdout);
  }
});

test("claude-code: with the plugin enabled, a read-only file the cleanup leaves alone does not stop it (#2)", notRoot, async (t) => {
  const home = tempHome(t);
  const env = configEnv(home);
  assert.equal((await runCli(home, ["install", "--harness", "claude-code"], env)).code, 0);
  enablePlugin(home, true);
  const mcpJson = join(home, "proj", ".mcp.json");
  mkdirSync(dirname(mcpJson));
  writeFileSync(mcpJson, readFileSync(join(home, ".claude.json"), "utf8"));
  chmodSync(mcpJson, 0o444);
  const r = await runCli(home, ["install", "--harness", "claude-code", "--project", dirname(mcpJson)], env);
  assert.equal(r.code, 0, r.stderr);
});

test("goose: a read-only config.yaml is refused with the entry; hints that are not UTF-8 don't fail an uninstall (#2)", notRoot, async (t) => {
  const home = tempHome(t);
  const env = configEnv(home);
  const dir = join(home, ".config", "goose");
  mkdirSync(dir, { recursive: true });
  const hints = Buffer.from("caf\u00e9\n", "latin1");
  writeFileSync(join(dir, ".goosehints"), hints);
  writeFileSync(join(dir, "config.yaml"), "mine: 1\n");
  chmodSync(join(dir, "config.yaml"), 0o444);
  let r = await runCli(home, ["install", "--harness", "goose"], env);
  assert.equal(r.code, 65, r.stdout + r.stderr);
  assert.match(r.stderr, /is read-only[^]*extensions:[^]*load-lock:/);
  chmodSync(join(dir, "config.yaml"), 0o644);
  for (const cmd of ["install", "uninstall"]) {
    r = await runCli(home, [cmd, "--harness", "goose"], env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  }
  assert.deepEqual(readFileSync(join(dir, ".goosehints")), hints);
});

test("hook commands: each path is one shell word, and the commands of any version are the installer's (#22)", () => {
  const pkg = { node: "/opt/my node/it's/node", cli: "/opt/$(x) `y`/dist/cli/main.js" } as Package;
  const line = hookLine(pkg, "codex", "stop", "linux");
  assert.equal(line, "'/opt/my node/it'\\''s/node' '/opt/$(x) `y`/dist/cli/main.js' hook codex stop");
  const windows = { node: "C:\\Program Files\\nodejs\\node.exe", cli: "C:\\new\\dist\\cli\\main.js" } as Package;
  assert.equal(hookLine(windows, "codex", "stop", "win32"), '"C:\\Program Files\\nodejs\\node.exe" "C:\\new\\dist\\cli\\main.js" hook codex stop');
  const onWindows = (node: string) => hookLine({ ...windows, node }, "codex", "stop", "win32");
  const rest = ' "C:\\new\\dist\\cli\\main.js" hook codex stop';
  for (const node of ["C:\\nodejs\\node.exe", "C:/nodejs/node.exe", "C:\\Users\\Ré\u0301mi_1\\v22.1.0+x-y\\node.exe", "D:\\用户\\node.exe", "C:\\PROGRA~1\\a@b#c\\node.exe"]) {
    assert.equal(onWindows(node), node.replaceAll("\\", "/") + rest, "PowerShell and Git Bash run it");
    assert.equal(hookCommand(onWindows(node), "codex")?.owner, "installer");
  }
  for (const node of ["C:\\a b\\node.exe", "C:\\a&b\\node.exe", "C:\\a(1)\\node.exe", "C:\\it's\\node.exe", "C:\\a,b\\node.exe"]) {
    assert.equal(onWindows(node), `"${node}"${rest}`);
    assert.equal(hookCommand(onWindows(node), "codex")?.owner, "installer");
  }
  const bare = `C:\\nodejs\\node.exe${rest}`;
  const cli = "/gone/dist/cli/main.js";
  for (const [cmd, owner] of [
    [line, "installer"],
    [hookLine(windows, "codex", "stop", "win32"), "installer"],
    [bare, "installer"],
    [`/usr/bin/node ${JSON.stringify(cli)} hook codex stop`, "installer"],
    [`/opt/my node/node ${JSON.stringify(cli)} hook codex stop`, "installer"],
    [`${windows.node} ${JSON.stringify(windows.cli)} hook codex stop`, "installer"],
    ["load-lock hook codex stop", "other"],
    [`cd /x && /usr/bin/node ${JSON.stringify(cli)} hook codex stop`, "other"],
    [`/usr/bin/node ${JSON.stringify(cli)} hook codex stop 2>/dev/null`, "other"],
    ["npx -y @aron98/load-lock hook codex stop", "other"],
    ["/opt/tool/main.js hook codex stop", undefined],
    [`/usr/bin/node ${JSON.stringify(cli)} hook claude-code stop`, undefined],
  ] as const) {
    assert.equal(hookCommand(cmd, "codex")?.owner, owner, cmd);
  }
  assert.equal(hookCommand(line, "codex")?.copy, "/opt/$(x) `y`");
});

test("mdSection: replaces the section in place, drops a second one, leaves one without its end marker (#22)", (t) => {
  const file = join(tempHome(t), "f.md");
  const S = (text: string) => `${MARKER_BEGIN}\n${text}\n${MARKER_END}`;
  const next = S("new \u2713") + "\n";
  for (const [name, before, after, outcome] of [
    ["in place", `caf\u00e9\n\n${S("old")}\n\nafter\n`, `caf\u00e9\n\n${next}\nafter\n`, "written"],
    ["at the end, without a newline", `a\n${S("old")}`, `a\n${S("new \u2713")}`, "written"],
    ["two sections", `${S("old")}\nb\n\n${S("older")}\nc\n`, `${next}b\nc\n`, "written"],
    ["up to date", `a\n\n${next}b\n`, `a\n\n${next}b\n`, "unchanged"],
    ["unterminated", `${MARKER_BEGIN}\nold\n`, `${MARKER_BEGIN}\nold\n`, "left"],
  ]) {
    writeFileSync(file, before);
    assert.equal(mdSection(file, next).outcome, outcome, name);
    assert.equal(readFileSync(file, "utf8"), after, name);
  }
});
