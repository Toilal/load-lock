/**
 * What `install`, `uninstall` and `setup` hold for load-lock's in the configs
 * of a harness (#22), run through the CLI against a temp HOME.
 */
import { type CleanupScope, cliMainPath, type CliResult, homeEnv, runNode, tempDir } from "./testutil.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";

const DIST = resolve(dirname(cliMainPath), "..");

/** A home that is also the project, and the CLI run from there. */
function sandbox(t: CleanupScope, extra: Record<string, string> = {}) {
  const home = tempDir("ll-own-", t);
  const env = homeEnv(home, { LOAD_LOCK_STATE_DIR: join(home, "ll-state"), ...extra });
  const run = (args: string[], cli = cliMainPath): Promise<CliResult> => runNode([cli, ...args, "--project", home], { env, cwd: home });
  const ok = async (args: string[], cli?: string) => {
    const r = await run(args, cli);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
    return r.stdout;
  };
  const write = (rel: string, data: unknown) => {
    const file = join(home, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data, null, 2) + "\n");
    return file;
  };
  const read = (rel: string) => readFileSync(join(home, rel), "utf8");
  return { home, env, run, ok, write, read };
}

/** Another copy of this build, where a global install would be. */
function otherCopy(home: string, dir = join("my prefix", "node_modules", "@aron98", "load-lock")): string {
  const root = join(home, dir);
  mkdirSync(root, { recursive: true });
  cpSync(DIST, join(root, "dist"), { recursive: true, filter: (f) => !f.startsWith(join(DIST, "test")) });
  cpSync(resolve(DIST, "..", "skills"), join(root, "skills"), { recursive: true });
  cpSync(resolve(DIST, "..", "package.json"), join(root, "package.json"));
  symlinkSync(resolve(DIST, "..", "node_modules"), join(root, "node_modules"));
  return root;
}

const NPX = { command: "npx", args: ["-y", "@aron98/load-lock@1.7.4", "mcp"] };
const MCP_FILES: Record<string, string> = {
  "claude-code": ".claude.json",
  cursor: ".cursor/mcp.json",
  "gemini-cli": ".gemini/settings.json",
  "copilot-cli": ".copilot/mcp-config.json",
  cline: ".cline/data/settings/cline_mcp_settings.json",
  "roo-code": ".roo/mcp.json",
};

for (const [harness, rel] of Object.entries(MCP_FILES)) {
  test(`${harness}: uninstall keeps an MCP server the user registered, whatever its name, and says so`, async (t) => {
    const { ok, write, read } = sandbox(t);
    const local = { command: "node", args: ["/src/load-lock/dist/mcp/main.js"] };
    for (const servers of [{ "load-lock": NPX }, { ll: NPX }, { "load-lock": local }]) {
      write(rel, { mcpServers: servers });
      const before = read(rel);
      const [name] = Object.keys(servers);
      const out = await ok(["uninstall", "--harness", harness]);
      assert.equal(read(rel), before);
      assert.match(out, new RegExp(`kept mcpServers\\.${name} in .*not written by load-lock install`));
    }
  });
}

test("codex, goose: uninstall keeps an MCP server the user registered, and says so", async (t) => {
  const { ok, write, read } = sandbox(t);
  for (const [harness, rel, text] of [
    ["codex", ".codex/config.toml", '[mcp_servers.load-lock]\ncommand = "npx"\nargs = ["-y", "@aron98/load-lock", "mcp"]\n'],
    ["codex", ".codex/config.toml", '# load-lock (added by `load-lock install`)\n[mcp_servers.load-lock]\ncommand = "npx"\nargs = ["-y", "@aron98/load-lock", "mcp"]\n'],
    ["goose", ".config/goose/config.yaml", "extensions:\n  load-lock:\n    type: stdio\n    cmd: npx\n"],
  ]) {
    write(rel, text);
    assert.match(await ok(["uninstall", "--harness", harness]), /kept .*load-lock.* not written by load-lock install/);
    assert.equal(read(rel), text);
  }
});

const HOOK_FILES: Record<string, string> = { "claude-code": ".claude/settings.json", codex: ".codex/hooks.json", cursor: ".cursor/hooks.json" };

for (const [harness, rel] of Object.entries(HOOK_FILES)) {
  test(`${harness}: uninstall removes the hooks of a copy at another path, as each version quotes them`, async (t) => {
    const { home, ok, write, read } = sandbox(t);
    const cli = join(home, "gone", "dist", "cli", "main.js");
    await ok(["install", "--harness", harness]);
    const installed = read(rel);
    const asOf = (command: (sub: string) => string) => installed.replace(/"command": ".* hook \S+ (\S+)"/g, (_, sub: string) => `"command": ${JSON.stringify(command(sub))}`);
    for (const command of [
      (sub: string) => `/usr/bin/node ${JSON.stringify(cli)} hook ${harness} ${sub}`,
      (sub: string) => `'/usr/bin/node' '${cli}' hook ${harness} ${sub}`,
    ]) {
      const text = asOf(command);
      assert.ok(text.includes("gone") && !text.includes(cliMainPath), text);
      write(rel, text);
      await ok(["uninstall", "--harness", harness]);
      assert.ok(!existsSync(join(home, rel)), "nothing else was in it");
    }
  });
}

test("a hook the user put in our group is kept by install and uninstall", async (t) => {
  const { ok, write, read } = sandbox(t);
  const rel = HOOK_FILES["claude-code"];
  await ok(["install", "--harness", "claude-code"]);
  const cfg = JSON.parse(read(rel));
  const mine = { type: "command", command: "/usr/local/bin/mine" };
  cfg.hooks.Stop[0].hooks.push(mine);
  write(rel, cfg);
  await ok(["install", "--harness", "claude-code"]);
  assert.equal(read(rel).split("hook claude-code stop").length, 2, "not duplicated");
  await ok(["uninstall", "--harness", "claude-code"]);
  assert.deepEqual(JSON.parse(read(rel)), { hooks: { Stop: [{ hooks: [mine] }] } });
});

/** The harnesses whose directory is in `~/.config`, which belongs to every program. */
const IN_DOT_CONFIG = ["opencode", "goose", "omac"];

for (const harness of ["claude-code", "opencode", "codex", "cursor", "gemini-cli", "copilot-cli", "cline", "roo-code", "goose", "omac"]) {
  const left = IN_DOT_CONFIG.includes(harness) ? [".config"] : [];
  test(`${harness}: install then uninstall in an empty home leaves ${left.length ? "an empty ~/.config only" : "nothing"}`, async (t) => {
    const { home, ok } = sandbox(t);
    const files = () => readdirSync(home, { recursive: true });
    assert.deepEqual(files(), []);
    await ok(["install", "--harness", harness]);
    assert.ok(files().length > left.length);
    await ok(["uninstall", "--harness", harness]);
    assert.deepEqual(files(), left);
  });
}

test("install from a moved copy refreshes the policy section, the hooks and the Codex table in place", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  const [md, toml, hooks] = [".codex/AGENTS.md", ".codex/config.toml", ".codex/hooks.json"];
  write(md, "# Mine\n");
  write(toml, 'model = "o3"\n');
  await ok(["install", "--harness", "codex"]);
  const section = read(md);
  write(md, section.replace("## load-lock", "## An older policy\n\nload-lock") + "\n# After\n");
  write(toml, read(toml) + '\n[tui]\ntheme = "dark"\n');

  const copy = otherCopy(home);
  const cli = join(copy, "dist", "cli", "main.js");
  const mcp = join(copy, "dist", "mcp", "main.js");
  await ok(["install", "--harness", "codex"], cli);
  assert.equal(read(md), section + "\n# After\n");
  assert.match(read(toml), /^model = "o3"\n\n# load-lock [^\n]*\n\[mcp_servers\.load-lock\]\ncommand = [^\n]*\nargs = \[[^\n]*\]\n\n\[tui\]\ntheme = "dark"\n$/);
  assert.ok(read(toml).includes(JSON.stringify(mcp)) && !read(toml).includes(DIST), read(toml));
  assert.ok(read(hooks).includes(cli) && !read(hooks).includes(cliMainPath), read(hooks));

  await ok(["uninstall", "--harness", "codex"]);
  assert.equal(read(md), "# Mine\n\n# After\n");
  assert.equal(read(toml), 'model = "o3"\n\n[tui]\ntheme = "dark"\n');
});

test("codex: a config.toml without a final newline is restored, and never joined with what follows our table", async (t) => {
  const { ok, write, read } = sandbox(t);
  const toml = ".codex/config.toml";
  for (const [after, restored] of [["", 'model = "o3"'], ["[tui]\n", 'model = "o3"\n[tui]\n']]) {
    write(toml, 'model = "o3"');
    await ok(["install", "--harness", "codex"]);
    write(toml, read(toml) + after);
    await ok(["uninstall", "--harness", "codex"]);
    assert.equal(read(toml), restored);
  }
});

test("install leaves a section without its end marker and says so, setup --yes too", async (t) => {
  const { ok, write, read } = sandbox(t);
  const md = ".gemini/GEMINI.md";
  await ok(["install", "--harness", "gemini-cli"]);
  const text = read(md).replace("<!-- load-lock:end -->\n", "mine\n");
  write(md, text);
  const left = /left the load-lock section in .*GEMINI\.md .*line 1 has no end marker/;
  assert.match(await ok(["install", "--harness", "gemini-cli"]), left);
  const settings = JSON.parse(read(".gemini/settings.json"));
  settings.mcpServers["load-lock"].args = ["/gone/dist/mcp/main.js"];
  write(".gemini/settings.json", settings);
  assert.match(await ok(["setup", "--yes"]), left);
  assert.equal(read(md), text);
});

test("the installed hooks run when the node and package paths hold spaces", { skip: process.platform === "win32" }, async (t) => {
  const bin = join(tempDir("ll own bin-", t), "it's node");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  const { home, env, ok, read } = sandbox(t, { PATH: `${bin}:${process.env.PATH}` });
  await ok(["install", "--harness", "claude-code"], join(otherCopy(home), "dist", "cli", "main.js"));
  const { command } = JSON.parse(read(".claude/settings.json")).hooks.SessionStart[0].hooks[0];
  assert.ok(command.includes("s node/node") && command.includes("my prefix"), command);
  const out = execFileSync("/bin/sh", ["-c", command], { env: { ...env, LOAD_LOCK_NO_SPAWN: "1" }, input: "{}", encoding: "utf8" });
  assert.match(out, /load-lock/);
});

test("opencode: XDG_CONFIG_HOME is where install writes; an entry at ~/.config is still seen, and moved or removed", async (t) => {
  const xdg = join(tempDir("ll-own-xdg-", t), "cfg");
  const { home, env, ok, write, read } = sandbox(t, { XDG_CONFIG_HOME: xdg });
  const old = ".config/opencode/opencode.json";
  const entries = { plugins: ["mine", "@aron98/load-lock"] };
  write(old, entries);
  const setup = async (...args: string[]) => JSON.parse(await ok(["setup", "--json", ...args]));
  const steps = (out: any) => out.plan.steps.filter((s: any) => s.harness === "opencode").map((s: any) => s.action);

  const out = await setup();
  const oc = out.inventory.harnesses.find((h: any) => h.harness === "opencode");
  assert.equal(oc.rung, "none", "OpenCode does not load it");
  assert.ok(oc.findings.some((f: string) => f.includes(join(home, old))), oc.findings.join("\n"));
  assert.deepEqual(steps(out), ["install"]);

  await setup("--yes");
  assert.equal(JSON.parse(readFileSync(join(xdg, "opencode", "opencode.json"), "utf8")).plugins.length, 1);
  assert.deepEqual(JSON.parse(read(old)).plugins, ["mine"]);
  assert.deepEqual(steps(await setup()), []);

  write(old, entries);
  await ok(["uninstall", "--harness", "opencode"]);
  assert.ok(!existsSync(join(xdg, "opencode")));
  assert.deepEqual(JSON.parse(read(old)).plugins, ["mine"]);

  // The two paths may lead to one file.
  mkdirSync(join(xdg, "opencode"), { recursive: true });
  symlinkSync(join(home, old), join(xdg, "opencode", "opencode.json"));
  assert.equal((await runNode([cliMainPath, "install", "--harness", "opencode"], { env })).code, 0);
  assert.equal(JSON.parse(read(old)).plugins.length, 2);
  assert.deepEqual(steps(await setup()), []);
});

test("setup from the home directory counts each file once, as the user's", async (t) => {
  const { ok } = sandbox(t);
  await ok(["install", "--harness", "claude-code"]);
  await ok(["install", "--harness", "cursor"]);
  const out = JSON.parse(await ok(["setup", "--json"]));
  const harness = (id: string) => out.inventory.harnesses.find((h: any) => h.harness === id);
  assert.deepEqual(harness("claude-code").integrations.map((i: any) => `${i.kind}:${i.scope}`).sort(), ["hooks:user", "mcp:user", "policy:user", "skill:user"]);
  assert.deepEqual(harness("cursor").integrations.map((i: any) => `${i.kind}:${i.owner}`).sort(), ["hooks:installer", "mcp:installer", "policy:installer"]);
  assert.deepEqual([...harness("claude-code").findings, ...harness("cursor").findings, ...out.plan.steps], []);
});

test("a file where a harness's directory would be is no wiring: setup and uninstall pass, install refuses", async (t) => {
  const { run, ok, write } = sandbox(t);
  for (const [harness, dir] of [["roo-code", ".roo"], ["cursor", ".cursor"], ["gemini-cli", ".gemini"], ["codex", ".codex"], ["goose", ".config/goose"]]) {
    write(dir, "mine\n");
    assert.match(await ok(["uninstall", "--harness", harness]), /nothing to remove/);
    const r = await run(["install", "--harness", harness]);
    assert.equal(r.code, 65, r.stdout + r.stderr);
    assert.match(r.stderr, /cannot be written/);
  }
  await ok(["setup", "--yes"]);
});

test("setup lists a local-scope server of ~/.claude.json only for the project that has it", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  await ok(["install", "--harness", "claude-code"]);
  const servers = async (projects: unknown) => {
    write(".claude.json", { ...JSON.parse(read(".claude.json")), projects });
    const out = JSON.parse(await ok(["setup", "--json"]));
    return out.inventory.harnesses[0].integrations.filter((i: any) => i.kind === "mcp").map((i: any) => i.detail);
  };
  for (const projects of [{}, { "/other": { mcpServers: { "load-lock": NPX } } }, { [home]: {} }, { [home]: null }]) {
    assert.deepEqual(await servers(projects), ["mcpServers.load-lock"], JSON.stringify(projects));
  }
  assert.deepEqual(await servers({ [home]: { mcpServers: { "load-lock": NPX } } }), ["mcpServers.load-lock", `projects["${home}"].mcpServers.load-lock`]);
});

test("opencode: a read-only config at ~/.config stops the install before it writes, when it has our entry", { skip: process.getuid?.() === 0 }, async (t) => {
  const xdg = join(tempDir("ll-own-xdg-", t), "cfg");
  const { home, run, ok, write } = sandbox(t, { XDG_CONFIG_HOME: xdg });
  const old = ".config/opencode/opencode.json";
  for (const plugins of [["mine"], ["mine", "@aron98/load-lock"]]) {
    chmodSync(write(old, { plugins }), 0o444);
    if (plugins.length === 1) {
      await ok(["install", "--harness", "opencode"]);
      await ok(["uninstall", "--harness", "opencode"]);
    } else {
      const r = await run(["install", "--harness", "opencode"]);
      assert.equal(r.code, 65, r.stdout + r.stderr);
      assert.ok(r.stderr.includes(`${join(home, old)} is read-only`), r.stderr);
      assert.ok(!existsSync(xdg) || readdirSync(xdg).length === 0, "nothing written");
    }
    chmodSync(join(home, old), 0o644);
  }
});

test("an entry of the same layout that runs another package is not load-lock's", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  const settings = ".claude/settings.json";
  for (const [name, ours] of [["other-tool", false], ["@aron98/load-lock", true], [undefined, true]] as const) {
    write("tool/package.json", { name });
    const command = `/usr/bin/node ${JSON.stringify(join(home, "tool", "dist", "cli", "main.js"))} hook claude-code stop`;
    write(settings, { hooks: { Stop: [{ hooks: [{ type: "command", command }] }] } });
    write(".claude.json", { mcpServers: { "load-lock": { command: "/usr/bin/node", args: [join(home, "tool", "dist", "mcp", "main.js")] } } });
    await ok(["uninstall", "--harness", "claude-code"]);
    for (const file of [settings, ".claude.json"]) assert.equal(existsSync(join(home, file)), !ours, `${name}: ${file}`);
    if (ours) continue;
    await ok(["install", "--harness", "claude-code"]);
    assert.ok(read(settings).includes(JSON.stringify(command)), "install keeps the hook");
  }
});

test("a hook of ours the user edited is theirs: kept, and reported by setup and uninstall", async (t) => {
  const { ok, write, read } = sandbox(t);
  const rel = HOOK_FILES["claude-code"];
  await ok(["install", "--harness", "claude-code"]);
  const edited = "hook claude-code stop 2>/dev/null";
  write(rel, read(rel).replace("hook claude-code stop", edited));
  const { plan } = JSON.parse(await ok(["setup", "--json"]));
  assert.ok(plan.steps.some((s: any) => s.action === "manual" && s.detail.includes("Stop:stop")), JSON.stringify(plan));
  assert.match(await ok(["uninstall", "--harness", "claude-code"]), /kept Stop:stop in .*settings\.json: not written by load-lock install/);
  assert.ok(read(rel).includes(edited));
});

test("codex: install never declares the server twice, however the config spells it", async (t) => {
  const { run, ok, write, read } = sandbox(t);
  const rel = ".codex/config.toml";
  const server = 'command = "npx"\nargs = ["-y", "@aron98/load-lock"]\n';
  for (const theirs of [
    `[mcp_servers.load-lock]\n${server}`,
    `[mcp_servers."load-lock"]\n${server}`,
    `[mcp_servers.'load-lock'] # mine\n${server}`,
    `  [ mcp_servers . load-lock ]\n${server}`,
    '[mcp_servers]\nload-lock = { command = "npx" }\n',
    '[mcp_servers]\nload-lock.command = "npx"\n',
    'x = [\n  [1, 2],\n]\nmcp_servers.load-lock.command = "npx"\n',
    '[mcp_servers]\nother.matrix = [\n  ["a"]\n]\nload-lock = { command = "npx" }\n',
    'mcp_servers.load-lock.command = "npx"\n',
  ]) {
    write(rel, theirs);
    assert.match(await ok(["install", "--harness", "codex"]), /kept \[mcp_servers\.load-lock\]/, theirs);
    assert.equal(read(rel), theirs);
  }
  for (const theirs of ['a = """\n[mcp_servers.load-lock]\n"""\n', "a = '''\n[mcp_servers]\nload-lock = 1\n'''\n", '[mcp_servers.load-lock.env]\nA = "1"\n', '# [mcp_servers.load-lock]\n[other]\nload-lock = 1\n']) {
    write(rel, theirs);
    await ok(["install", "--harness", "codex"]);
    assert.ok(read(rel).startsWith(theirs) && read(rel).includes("\n[mcp_servers.load-lock]\ncommand"), theirs);
  }
  const inline = 'mcp_servers = { other = { command = "x" } }\n';
  write(rel, inline);
  const r = await run(["install", "--harness", "codex"]);
  assert.equal(r.code, 65, r.stdout + r.stderr);
  assert.equal(read(rel), inline);
});

test("codex: uninstall removes our table with the keys and the subtables added to it, and nothing else", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  const rel = ".codex/config.toml";
  await ok(["install", "--harness", "codex"]);
  const ours = read(rel);
  const sub = '\n[mcp_servers.load-lock.tools.acquire]\napproval_mode = "approve"\n';
  const quoted = `[profiles.p]\ninstructions = """\n${sub}keep "this"\n"""\nmodel = "m"\n`;
  const cases: [text: string, left: string | undefined][] = [
    [`${ours}startup_timeout_sec = 20\n`, undefined],
    [`${ours}# slow machine\nstartup_timeout_sec = 20\n${sub}`, undefined],
    [`model = "x"\n\n${ours}startup_timeout_sec = 20\n${sub}\n# theirs\n[other]\na = 1\n`, 'model = "x"\n\n# theirs\n[other]\na = 1\n'],
    [`${ours}\n[other]\na = 1\n${sub}\n[last]\nb = 2\n`, "\n[other]\na = 1\n\n[last]\nb = 2\n"],
    ...["[mcp_servers.other]", "[[skills.config]]", "  [[ skills . config ]] # theirs", '[projects."/a\\"b"]', "[projects.'/a.b']", "[not understood]"].map((header): [string, string] => [
      `${ours}${sub}\n${header}\ncommand = "x"\n\n[[skills.config]]\npath = "y"\n`,
      `\n${header}\ncommand = "x"\n\n[[skills.config]]\npath = "y"\n`,
    ]),
    [`${ours}matrix = [\n  ["a"],\n  [1]\n]\nnote = """\n[y]\n"""\n\n[other]\na = 1\n`, "\n[other]\na = 1\n"],
    [`${ours}# last\n`, "# last\n"],
    [`${ours}broken = [\n\n[other]\na = 1\n`, "broken = [\n\n[other]\na = 1\n"],
    [`${ours}\n[mcp_servers.load-lock.x] junk\na = 1\n`, "\n[mcp_servers.load-lock.x] junk\na = 1\n"],
    [`${quoted}\n${ours}`, quoted],
    [`model = "x"\n\n${ours}startup_timeout_sec = 20\n${sub}\n[other]\na = 1\n`.replaceAll("\n", "\r\n"), 'model = "x"\r\n\r\n[other]\r\na = 1\r\n'],
    [`[[skills.config]]\npath = "y"\n\n${ours}`, '[[skills.config]]\npath = "y"\n'],
    [`${ours}\n[[mcp_servers.load-lock.more]]\na = 1\n\n[[theirs]]\na = 1\n`, "\n[[theirs]]\na = 1\n"],
  ];
  for (const [text, left] of cases) {
    write(rel, text);
    await ok(["uninstall", "--harness", "codex"]);
    assert.equal(existsSync(join(home, rel)) ? read(rel) : undefined, left, text);
  }
});

test("goose: the block takes the indent of the extensions already there", async (t) => {
  const { ok, write, read } = sandbox(t);
  const rel = ".config/goose/config.yaml";
  for (const indent of [" ", "  ", "    "]) {
    for (const lead of ["", "\n", "# mine\n"]) {
      const theirs = `extensions:\n${lead}${indent}developer:\n${indent}  enabled: true\nGOOSE_MODE: auto\n`;
      write(rel, theirs);
      await ok(["install", "--harness", "goose"]);
      await ok(["install", "--harness", "goose"]);
      const lines = read(rel).split("\n");
      assert.deepEqual(lines.filter((l) => /^\s+(load-lock|developer):$/.test(l)), [`${indent}load-lock:`, `${indent}developer:`]);
      assert.ok(lines.includes(`${indent}  type: stdio`));
      await ok(["uninstall", "--harness", "goose"]);
      assert.equal(read(rel), theirs);
    }
  }
});

test("install --json tells on stderr of a policy section it left as it was", async (t) => {
  const { run, write } = sandbox(t);
  const install = () => run(["install", "--harness", "gemini-cli", "--json"]);
  assert.equal((await install()).stderr, "");
  const file = write(".gemini/GEMINI.md", "<!-- load-lock:begin -->\nmine\n");
  const r = await install();
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stderr.includes(file), r.stderr);
});

const GOOSE = ".config/goose/config.yaml";
const DEVELOPER = "  developer:\n    args: ['x']\n    cmd: \"/usr/bin/dev\"   # mine\n    enabled: true\n";
const MEMORY = "  memory:\n    envs: {}\n    type: builtin\n\nGOOSE_MODE: auto\n";
const NODE = "/opt/my node/bin/node";
const MCP = "/gone/load-lock/dist/mcp/main.js";

test("goose: uninstall removes our entry without its comments, whatever wrote the YAML again (#89)", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  const uncommented = () => read(GOOSE).split("\n").filter((l) => !/^\s*# load-lock:/.test(l)).join("\n").replace(/ # load-lock-created.*/, "");
  for (const before of [`extensions:\n${DEVELOPER}${MEMORY}`, "GOOSE_MODE: auto\n", undefined]) {
    if (before === undefined) rmSync(join(home, GOOSE));
    else write(GOOSE, before);
    await ok(["install", "--harness", "goose"]);
    write(GOOSE, uncommented());
    assert.ok(!read(GOOSE).includes("# load-lock"));
    assert.ok(!(await ok(["uninstall", "--harness", "goose"])).includes("not written by load-lock install"));
    assert.equal(existsSync(join(home, GOOSE)) ? read(GOOSE) : undefined, before);
  }
  for (const entry of [
    `  load-lock:\n    args:\n    - ${MCP}\n    bundled: null\n    cmd: ${NODE}\n    enabled: true\n    env_keys: []\n    envs:\n      A: b\n    name: load-lock\n    timeout: 300\n    type: stdio\n`,
    `  load-lock:   # mine\n    type: stdio\n\n    args:\n      - '${MCP}' # path\n    cmd: "${NODE}"\n    # slow\n`,
    `  "load-lock":\n      args: [ ${MCP}, ]\n      description: |\n        cmd: other\n      'cmd': '${NODE}'\n`,
    '  load-lock:\n    args:\n    - "/home/r\\xE9mi/dist/mcp/main.js"\n    cmd: "/home/r\\xe9mi/a\\\\xb/node"\n',
  ]) {
    for (const eol of ["\n", "\r\n"]) {
      for (const [above, below] of [[DEVELOPER, MEMORY], ["", DEVELOPER + MEMORY], [DEVELOPER + MEMORY.split("\n\n")[0] + "\n", "GOOSE_MODE: auto\n"], ["# my tools\n", MEMORY]]) {
        const file = (ours: string) => `a: 1\nextensions:\n${above}${ours}${below}`.replaceAll("\n", eol);
        write(GOOSE, file(entry));
        await ok(["uninstall", "--harness", "goose"]);
        assert.equal(read(GOOSE), file(""));
      }
    }
  }
});

test("goose: an entry without its comments is replaced by install, and a later uninstall leaves nothing (#89)", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  const entry = `  load-lock:\n    args:\n    - ${MCP}\n    cmd: ${NODE}\n`;
  for (const [file, left] of [
    [`extensions:\n# my tools\n${entry}${MEMORY}`, `extensions:\n# my tools\n${MEMORY}`],
    [`extensions:\n${entry}`, undefined],
    [`extensions: # load-lock-created (managed by \`load-lock install\`)\n${entry}# my tools\n${MEMORY}`, undefined],
  ] as [file: string, left: string | undefined][]) {
    write(GOOSE, file);
    const { plan } = JSON.parse(await ok(["setup", "--json"]));
    assert.ok(plan.steps.some((s: any) => s.harness === "goose" && s.action === "install"), JSON.stringify(plan));
    await ok(["install", "--harness", "goose"]);
    assert.equal(read(GOOSE).match(/load-lock:$/gm)?.length, 1, read(GOOSE));
    assert.ok(!read(GOOSE).includes(MCP));
    await ok(["uninstall", "--harness", "goose"]);
    if (file.includes("load-lock-created")) assert.ok(read(GOOSE).startsWith("extensions:") && read(GOOSE).endsWith(MEMORY), read(GOOSE));
    else assert.equal(existsSync(join(home, GOOSE)) ? read(GOOSE) : undefined, left);
  }
});

test("goose: a load-lock extension that runs something else, or cannot be read with certainty, is kept and reported (#89)", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  write("tool/package.json", { name: "other-tool" });
  const entry = (cmd: string, args: string) => `  load-lock:\n    type: stdio\n    cmd: ${cmd}\n    args: ${args}\n`;
  for (const theirs of [
    entry("npx", '["-y", "@aron98/load-lock", "mcp"]'),
    entry("node", `["${MCP}"]`),
    entry(NODE, `["${MCP}", "--verbose"]`),
    entry(NODE, `\n    - ${MCP}\n    - --verbose`),
    entry(NODE, '["/src/mine.js"]'),
    entry(NODE, `["${join(home, "tool", "dist", "mcp", "main.js")}"]`),
    entry(NODE, "[]"),
    entry(NODE, `&args ["${MCP}"]`),
    entry(NODE, `[\n      "${MCP}"\n    ]`),
    entry(`>-\n      ${NODE}`, `["${MCP}"]`),
    entry(NODE, `["${MCP}"]\n    cmd: /usr/bin/mine`),
    entry(NODE, `["${MCP}"]\n    <<: *defaults`),
    entry(NODE, `["${MCP}"]\n    envs: &envs {}`),
    entry(NODE, `["${MCP}"]`).replace("load-lock:", "load-lock: &ours"),
    entry(NODE, `["${MCP}"]`).repeat(2),
    `  load-lock: {type: stdio, cmd: "${NODE}", args: ["${MCP}"]}\n`,
  ]) {
    const file = `extensions:\n${DEVELOPER}${theirs}${MEMORY}`;
    write(GOOSE, file);
    assert.match(await ok(["uninstall", "--harness", "goose"]), /kept extensions\.load-lock in .* not written by load-lock install/, theirs);
    assert.equal(read(GOOSE), file);
  }
  const nested = `extensions:\n  developer:\n    envs:\n      load-lock:\n        cmd: ${NODE}\n        args: ["${MCP}"]\n`;
  write(GOOSE, nested);
  await ok(["uninstall", "--harness", "goose"]);
  assert.equal(read(GOOSE), nested);
});

test("goose: setup refreshes our marked entry when its copy is gone, whatever was added to it (#89)", async (t) => {
  const { ok, write, read } = sandbox(t);
  await ok(["install", "--harness", "goose"]);
  const stale = read(GOOSE).replace(/args: .*/, `args: ["${MCP}"]`);
  for (const added of ["", '    description: "build &test"\n', "    envs: &envs {}\n", "    <<: *defaults\n", "    timeout: 1\n    timeout: 2\n"]) {
    write(GOOSE, stale.replace("    type: stdio\n", (line) => line + added));
    assert.ok(read(GOOSE).includes(added));
    const { plan } = JSON.parse(await ok(["setup", "--json"]));
    assert.ok(plan.steps.some((s: any) => s.harness === "goose" && s.action === "install"), added);
  }
});

const HEADER = "extensions: # load-lock-created (managed by `load-lock install`)";
/** The lines of a config, less those of our marked block. */
const withoutBlock = (text: string) => text.replace(/^ *# load-lock:begin[^]*?# load-lock:end\r?\n/m, "");
const entriesIn = (text: string) => text.match(/^ +(["']?)load-lock\1[ \t]*:/gm)?.length ?? 0;

test("goose: a comment in the first column does not hide the extensions below it (#100)", async (t) => {
  const { ok, write, read } = sandbox(t);
  await ok(["install", "--harness", "goose"]);
  const installed = read(GOOSE) + "# my tools\n\n" + DEVELOPER;
  write(GOOSE, installed);
  await ok(["install", "--harness", "goose"]);
  assert.equal(read(GOOSE), installed);
  await ok(["uninstall", "--harness", "goose"]);
  assert.equal(read(GOOSE), `${HEADER}\n# my tools\n\n${DEVELOPER}`);

  const theirs = (entry: string) => `extensions:\n# my tools\n${DEVELOPER}# more\n${entry}${MEMORY}`;
  write(GOOSE, theirs("  load-lock:\n    cmd: npx\n"));
  await ok(["install", "--harness", "goose"]);
  assert.equal(entriesIn(read(GOOSE)), 1);
  assert.equal(withoutBlock(read(GOOSE)), theirs(""));
});

test("goose: a config saved with CRLF keeps one extensions key and its line ends (#100)", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  for (const before of [undefined, "GOOSE_MODE: auto\r\n"]) {
    if (before === undefined) rmSync(join(home, GOOSE), { force: true });
    else write(GOOSE, before);
    await ok(["install", "--harness", "goose"]);
    const crlf = read(GOOSE).replace(/\r?\n/g, "\r\n");
    assert.equal(before === undefined || read(GOOSE) === crlf, true, "install writes the line ends of the file");
    write(GOOSE, crlf);
    await ok(["install", "--harness", "goose"]);
    assert.equal(read(GOOSE), crlf);
    await ok(["uninstall", "--harness", "goose"]);
    assert.equal(existsSync(join(home, GOOSE)) ? read(GOOSE) : undefined, before);
  }
});

test("goose: the extensions key is found in each of its spellings, and nowhere else (#100)", async (t) => {
  const { ok, write, read } = sandbox(t);
  for (const header of ['"extensions":', "'extensions':", "extensions :", "extensions:   # mine", '"exten\\x73ions" :', "\uFEFFextensions:"]) {
    for (const below of [DEVELOPER, ""]) {
      const before = `${header}\n${below}GOOSE_MODE: auto\n`;
      write(GOOSE, before);
      await ok(["install", "--harness", "goose"]);
      assert.equal(withoutBlock(read(GOOSE)), before);
      assert.equal(entriesIn(read(GOOSE)), 1);
      await ok(["uninstall", "--harness", "goose"]);
      assert.equal(read(GOOSE), before);
    }
  }
  for (const before of [
    'NOTE: "\nextensions:\n  load-lock: {}\n"\n',
    "---\nNOTE: |+\n  extensions:\n  it's\n\n",
    "LIST:\n- a: it's\n  b: [x,\nextensions]\n",
    "NOTE: it\n  'extensions: {\n",
  ]) {
    write(GOOSE, before);
    await ok(["install", "--harness", "goose"]);
    assert.ok(read(GOOSE).startsWith(before) && read(GOOSE).includes(`\n${HEADER}\n`), read(GOOSE));
    await ok(["uninstall", "--harness", "goose"]);
    assert.equal(read(GOOSE), before);
  }
});

const refusal = async ({ run, write, read }: ReturnType<typeof sandbox>, text: string, says: RegExp) => {
  const file = write(GOOSE, text);
  const { inventory } = JSON.parse((await run(["setup", "--json"])).stdout);
  const { findings } = inventory.harnesses.find((h: any) => h.harness === "goose");
  assert.ok(findings.some((x: string) => x.includes(file) && says.test(x)), `${text}: ${findings.join("\n")}`);
  const r = await run(["install", "--harness", "goose"]);
  assert.equal(r.code, 65, text + r.stdout + r.stderr);
  assert.ok(r.stderr.includes(file) && r.stderr.includes("the file was left unchanged"), r.stderr);
  assert.match(r.stderr, says);
  assert.match(r.stderr, /by hand:\n[^]*load-lock:\n/, "with the entry to add");
  assert.equal(read(GOOSE), text);
};

test("goose: a load-lock extension of the user's that install cannot replace is refused, a finding of setup, and kept by setup --yes (#100)", async (t) => {
  const box = sandbox(t);
  for (const entry of [
    "  load-lock: {type: stdio, cmd: npx}\n",
    '  "load-lock":\n    cmd: npx\n',
    "  'load-lock' :\n    cmd: npx\n",
    "  load-lock: &a\n    cmd: npx\n",
  ]) {
    const text = `extensions:\n${DEVELOPER}# more\n${entry}${MEMORY}`;
    await refusal(box, text, /`load-lock` extension on line 7 that load-lock cannot replace/);
    assert.match(await box.ok(["setup", "--yes"]), /extensions\.load-lock in .* was not written by `load-lock install`; keep it/);
    assert.match(await box.ok(["uninstall", "--harness", "goose"]), /kept extensions\.load-lock/);
    assert.equal(box.read(GOOSE), text);
  }
});

test("goose: a load-lock extension of the user's with an anchor used elsewhere is not replaced, however the alias is written (#100)", async (t) => {
  const box = sandbox(t);
  const entry = "extensions:\n  load-lock:\n    envs: &env {A: b}\n    cmd: npx\n";
  for (const developer of [
    "  developer:\n    envs: *env\n",
    "  developer: {name: it's, envs: *env, note: that's}\n",
    '  developer: {"name":"x","envs":*env}\n',
    "  developer:\n    all: [*env]\n",
  ]) {
    await refusal(box, entry + developer, /an alias, \*env on line \d, of an anchor on line 3/);
    await box.ok(["setup", "--yes"]);
    assert.equal(box.read(GOOSE), entry + developer);
  }
  for (const developer of ["  developer:\n    envs: {}\n", "  developer:\n    name: it's *other, that's\n"]) {
    box.write(GOOSE, entry + developer);
    await box.ok(["install", "--harness", "goose"]);
    assert.equal(withoutBlock(box.read(GOOSE)), `extensions:\n${developer}`);
  }
});

test("goose: an entry of ours whose anchor is used elsewhere is left by uninstall, with the reason (#100)", async (t) => {
  const { run, ok, write, read } = sandbox(t);
  await ok(["install", "--harness", "goose"]);
  const text = read(GOOSE).replace("    type: stdio\n", (l) => l + "    envs: &env {A: b}\n") + "  developer:\n    envs: *env\n";
  write(GOOSE, text);
  const r = await run(["uninstall", "--harness", "goose"]);
  assert.equal(r.code, 65, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /an alias, \*env on line \d+/);
  assert.equal(read(GOOSE), text);
});

test("goose: a config.yaml that cannot be edited by lines is refused, and a finding of setup (#100)", async (t) => {
  const box = sandbox(t);
  const value = /an `extensions` value that is not a block mapping on line 1/;
  const name = /something else than the name of an extension on line 2/;
  const key = (line: number) => new RegExp("something else than a `key:` of a block mapping on line " + line);
  for (const [text, says] of [
    ["extensions: {}\n", value],
    ["extensions: &all\n  developer: {}\n", value],
    ["extensions:\n  {}\n", name],
    ["extensions:\n- developer\n", name],
    ["extensions:\n  ? load-lock\n  : {cmd: npx}\n", name],
    ["extensions:\n  &a load-lock:\n    cmd: npx\n", name],
    ["extensions:\n  a: 1\n'extensions':\n  b: 1\n", /a second `extensions` key on line 3/],
    ["extensions:\n  load-lock:\n    cmd: npx\n  'load-lock': {}\n", /a second `load-lock` extension on line 4/],
    ["{GOOSE_MODE: auto}\n", key(1)],
    ["  GOOSE_MODE: auto\n", key(1)],
    ["GOOSE_MODE: auto\n---\nextensions:\n", key(2)],
    ["GOOSE_MODE: auto\n...\n", key(2)],
    ["? extensions\n: a: 1\n", key(1)],
    ["<<: *base\n", /a merge key, which may bring `extensions`, on line 1/],
    ['GOOSE_MODE: "auto\nextensions:\n', /a quote or bracket that is never closed, or closed too early, on line 1/],
    ['GOOSE_MODE: "a" b\n', /closed too early, on line 1/],
    ["a: 1\rextensions:\r  developer: {}\r", /a carriage return that does not end the line on line 1/],
  ] as [string, RegExp][]) {
    await refusal(box, text, says);
  }
});

test("goose: a config that Goose can use is not broken for setup --yes and doctor, though install does not edit it (#100)", async (t) => {
  const { home, env, run, ok, write, read } = sandbox(t, { LOAD_LOCK_NO_SPAWN: "1" });
  const warnings = async () => JSON.parse((await runNode([cliMainPath, "doctor", "--json"], { env, cwd: home })).stdout).warnings.filter((w: string) => w.startsWith("goose"));
  const plan = async () => JSON.parse(await ok(["setup", "--json"])).plan.steps.filter((s: any) => s.harness === "goose");
  await ok(["install", "--harness", "goose"]);
  const complete = read(GOOSE) + "...\n";
  write(GOOSE, complete);
  assert.deepEqual(await plan(), []);
  await ok(["setup", "--yes"]);
  assert.deepEqual(await warnings(), []);
  assert.equal(read(GOOSE), complete);
  await ok(["uninstall", "--harness", "goose"]);

  for (const text of [
    "extensions: {load-lock: {type: stdio, cmd: npx, args: [load-lock-mcp]}}\n",
    "extensions: {}\nPROJECT: /home/me/load-lock\n",
    "---\nextensions:\n  load-lock:\n    cmd: npx\n---\n",
    "extensions: {load-lock: {cmd: npx}}\r",
  ]) {
    write(GOOSE, text);
    assert.ok(!(await plan()).some((s: any) => s.action === "install"), text);
    await ok(["setup", "--yes"]);
    assert.deepEqual(await warnings(), [], text);
    assert.equal(read(GOOSE), text);
  }

  for (const text of ['extensions:\n  load-lock:\n    cmd: "npx\n', "extensions:\n  load-lock:\n    cmd: npx\nextensions:\n  a: {}\n", "extensions:\n  load-lock:\n    cmd: npx\n  load-lock: {cmd: npx}\n"]) {
    write(GOOSE, text);
    assert.equal((await warnings()).length, 1, text);
    assert.equal((await run(["setup", "--yes"])).code, 65, text);
    assert.equal(read(GOOSE), text);
  }
});

test("goose: under a quote that is never closed, uninstall removes our marked entry and says why another one stays (#100)", async (t) => {
  const { run, ok, write, read } = sandbox(t);
  await ok(["install", "--harness", "goose"]);
  const marked = read(GOOSE).replace(/ # load-lock-created.*/, "");
  const quote = 'GOOSE_MODE: "auto\n';
  write(GOOSE, quote + marked);
  await ok(["uninstall", "--harness", "goose"]);
  assert.equal(read(GOOSE), `${quote}extensions:\n`);

  const unmarked = marked.replace(/^ *# load-lock:.*\n/gm, "");
  for (const entry of [unmarked, unmarked.replaceAll('"', "")]) {
    write(GOOSE, quote + entry);
    const r = await run(["uninstall", "--harness", "goose"]);
    assert.equal(r.code, 65, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /a quote or bracket that is never closed, or closed too early, on line 1/);
    assert.equal(read(GOOSE), quote + entry);
  }
});

test("goose: an entry goes whole, up to its last line, and the blank lines after it stay, the end of the file included (#100)", async (t) => {
  const { ok, write, read } = sandbox(t);
  for (const last of [
    "    description: |\n\n      one\n\n      two\n",
    "    description: |+\n      one\n\n      # two\n",
    "    description: >-\n      # one\n\n\n      # two\n    # mine\n",
    '    description: "one\n\n      # two"\n',
    "    description: one\n\n      two\n",
    "    enabled: true\n    # mine\n    # more\n",
    "    # mine\n\n  # more\n    enabled: true\n",
    "    enabled: true\n\n      # mine\n",
  ]) {
    const entry = (cmd: string) => `  load-lock:\n    cmd: ${cmd}\n    args: ["${MCP}"]\n${last}`;
    for (const after of ["", "\n" + DEVELOPER, "\n\nGOOSE_MODE: auto\n", "  # theirs\n    # theirs\n" + DEVELOPER]) {
      const file = (ours: string) => `extensions:\n  memory:\n    note: |\n      kept\n${ours}${after}`;
      write(GOOSE, file(entry("npx")));
      await ok(["install", "--harness", "goose"]);
      assert.equal(withoutBlock(read(GOOSE)), file(""));
      write(GOOSE, file(entry(NODE)));
      await ok(["uninstall", "--harness", "goose"]);
      assert.equal(read(GOOSE), file(""));
    }
  }
});

const PROFILE = ".config/omac/sandbox-profiles/default.json";

test("omac: the read grant of an earlier copy goes with install and uninstall, those of the user stay (#89)", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  const [first, second] = ["one", "two"].map((dir) => realpathSync(otherCopy(home, dir)));
  const cli = (root: string) => join(root, "dist", "cli", "main.js");
  const reads = () => JSON.parse(read(PROFILE)).filesystem.read;
  write("tool/package.json", { name: "other-tool" });
  const theirs = [join(home, "tool"), "~/notes", "."];

  await ok(["install", "--harness", "omac"], cli(first));
  assert.deepEqual(reads(), [first]);
  const out = await ok(["install", "--harness", "omac"], cli(second));
  assert.deepEqual(reads(), [second]);
  assert.ok(out.includes(`filesystem.read -= ${first}`), out);
  await ok(["uninstall", "--harness", "omac"], cli(second));
  assert.ok(!existsSync(join(home, PROFILE)), "nothing else was in it");

  write(PROFILE, { filesystem: { read: [...theirs, first, second] } });
  await ok(["install", "--harness", "omac"], cli(second));
  assert.deepEqual(reads(), [...theirs, second]);
  write(PROFILE, { filesystem: { read: [first, ...theirs, second] } });
  await ok(["uninstall", "--harness", "omac"], cli(second));
  assert.deepEqual(reads(), theirs);

  const link = join(home, "link");
  symlinkSync(second, link);
  write(PROFILE, { filesystem: { read: [link, `${second}/`, first, second] } });
  await ok(["install", "--harness", "omac"], cli(second));
  assert.deepEqual(reads(), [link, `${second}/`, second], "other spellings of the running copy");

  const gone = join(home, "gone");
  write(PROFILE, { filesystem: { read: [gone, second] } });
  assert.match(await ok(["uninstall", "--harness", "omac"], cli(second)), new RegExp(`kept filesystem\\.read ${gone} in `));
  assert.deepEqual(reads(), [gone]);
});

test("omac: setup grants the running copy in place of another or removed one, and plans nothing once it is granted (#117)", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  const [first, second] = ["one", "two"].map((dir) => realpathSync(otherCopy(home, join(dir, "node_modules", "@aron98", "load-lock"))));
  const cli = (root: string) => join(root, "dist", "cli", "main.js");
  const reads = () => JSON.parse(read(PROFILE)).filesystem.read;
  const setup = async (root: string) => {
    const { inventory, plan } = JSON.parse(await ok(["setup", "--json"], cli(root)));
    return {
      findings: inventory.harnesses.find((h: any) => h.harness === "omac").findings,
      steps: plan.steps.filter((s: any) => s.harness === "omac").map((s: any) => s.action),
    };
  };

  await ok(["install", "--harness", "omac"], cli(first));
  const profile = JSON.parse(read(PROFILE));
  const withReads = (...list: string[]) => write(PROFILE, { ...profile, filesystem: { ...profile.filesystem, read: list } });
  assert.deepEqual(await setup(first), { findings: [], steps: [] });

  const planned = await setup(second);
  assert.deepEqual(planned.steps, ["install"]);
  assert.ok(planned.findings.some((f: string) => f.includes(second)), planned.findings.join("\n"));
  await ok(["setup", "--yes"], cli(second));
  assert.deepEqual(reads(), [second], "another copy");
  assert.deepEqual(await setup(second), { findings: [], steps: [] });

  const link = join(home, "link");
  symlinkSync(second, link);
  for (const list of [[link], [`${second}/`], [first, second], [join(home, "two")]]) {
    withReads(...list);
    assert.deepEqual((await setup(second)).steps, [], list.join(", "));
  }

  for (const malformed of ["/docs", [1]]) {
    write(PROFILE, { ...profile, filesystem: { ...profile.filesystem, read: malformed } });
    assert.deepEqual((await setup(second)).steps, [], "a list that install refuses");
  }
  withReads(".", `${second}/dist`);
  assert.deepEqual((await setup(second)).steps, ["install"], "a part of it, and a relative path");

  withReads(first);
  rmSync(first, { recursive: true });
  assert.deepEqual((await setup(second)).steps, ["install"]);
  await ok(["setup", "--yes"], cli(second));
  assert.deepEqual(reads(), [second], "a removed copy");
});

test("omac: install and setup keep the grant of another copy while a harness runs it (#117)", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  const [first, second] = ["one", "two"].map((dir) => realpathSync(otherCopy(home, dir)));
  const cli = (root: string) => join(root, "dist", "cli", "main.js");
  const reads = () => JSON.parse(read(PROFILE)).filesystem.read;
  const byHand = { mcpServers: { "load-lock": { command: "node", args: [join(first, "dist", "mcp", "main.js")] } } };

  await ok(["install", "--harness", "omac"], cli(first));
  await ok(["install", "--harness", "claude-code"], cli(first));
  const profile = read(PROFILE);
  for (const cmd of [["setup", "--yes"], ["install", "--harness", "omac"]]) {
    write(PROFILE, profile);
    const out = await ok(cmd, cli(second));
    assert.deepEqual(reads(), [first, second], cmd.join(" "));
    if (cmd[0] === "install") assert.ok(out.includes(`kept filesystem.read ${first}`), out);
  }
  const { plan } = JSON.parse(await ok(["setup", "--json"], cli(second)));
  assert.ok(!plan.steps.some((s: any) => s.harness === "omac"), "both granted");

  await ok(["install", "--harness", "claude-code"], cli(second));
  await ok(["install", "--harness", "omac"], cli(second));
  assert.deepEqual(reads(), [second], "nothing runs it any more");

  write(PROFILE, profile);
  write(".cursor/mcp.json", byHand);
  await ok(["install", "--harness", "omac"], cli(second));
  assert.deepEqual(reads(), [first, second], "run by an entry of the user");
  await ok(["uninstall", "--harness", "omac"], cli(second));
  assert.ok(!existsSync(join(home, PROFILE)), "uninstall removes both");
});

test("omac: install and setup keep the grant of the copy on PATH, which the Claude Code plugin runs, and of a cached one (#117)", async (t) => {
  const bin = tempDir("ll-bin-", t);
  const { home, ok, write, read } = sandbox(t, { PATH: `${bin}${delimiter}${process.env.PATH}`, npm_config_cache: "", XDG_CACHE_HOME: "" });
  const pkg = join("node_modules", "@aron98", "load-lock");
  const [onPath, cached, unused, running] = ["bun", ".cache/opencode", "unused", "npm"].map((dir) => realpathSync(otherCopy(home, join(dir, pkg))));
  const cli = (root: string) => join(root, "dist", "cli", "main.js");
  const reads = () => JSON.parse(read(PROFILE)).filesystem.read;
  chmodSync(cli(onPath), 0o755);
  symlinkSync(cli(onPath), join(bin, "load-lock"));
  write(".claude/settings.json", { enabledPlugins: { "load-lock-plugin@load-lock": true } });

  await ok(["install", "--harness", "omac"], cli(onPath));
  const profile = JSON.parse(read(PROFILE));
  profile.filesystem.read = [onPath, cached, unused];
  for (const cmd of [["setup", "--yes"], ["install", "--harness", "omac"]]) {
    write(PROFILE, profile);
    await ok(cmd, cli(running));
    assert.deepEqual(reads(), [onPath, cached, running], cmd.join(" "));
  }
  await ok(["uninstall", "--harness", "omac"], cli(running));
  assert.ok(!existsSync(join(home, PROFILE)), "uninstall removes them all");
});

test("omac: a copy that is gone, or that setup moves its harness away from, loses its grant (#117)", async (t) => {
  const { home, ok, read, write } = sandbox(t);
  const [first, second] = ["one", "two"].map((dir) => realpathSync(otherCopy(home, join(dir, "node_modules", "@aron98", "load-lock"))));
  const cli = (root: string) => join(root, "dist", "cli", "main.js");
  const reads = () => JSON.parse(read(PROFILE)).filesystem.read;
  const settings = ".claude/settings.json";

  await ok(["install", "--harness", "omac"], cli(first));
  await ok(["install", "--harness", "claude-code"], cli(first));
  const profile = read(PROFILE);
  const { SessionStart: _, ...hooks } = JSON.parse(read(settings)).hooks;
  write(settings, { hooks });
  await ok(["setup", "--yes"], cli(second));
  assert.deepEqual(reads(), [second], "its harness is installed again first");

  await ok(["install", "--harness", "claude-code"], cli(first));
  write(PROFILE, profile);
  rmSync(first, { recursive: true });
  await ok(["install", "--harness", "omac"], cli(second));
  assert.deepEqual(reads(), [second], "gone");
});

test("omac: setup from a cache copy asks for a global install only when no granted copy is left (#117)", async (t) => {
  const { home, ok } = sandbox(t, { npm_config_cache: "" });
  const global = realpathSync(otherCopy(home));
  const cached = otherCopy(home, join(".npm", "_npx", "abc", "node_modules", "@aron98", "load-lock"));
  const cli = (root: string) => join(root, "dist", "cli", "main.js");
  const actions = async () =>
    JSON.parse(await ok(["setup", "--json"], cli(cached))).plan.steps.filter((s: any) => s.harness === "omac").map((s: any) => s.action);

  await ok(["install", "--harness", "omac"]);
  assert.deepEqual(await actions(), [], "installed from a checkout: no read grant");
  await ok(["install", "--harness", "omac"], cli(global));
  assert.deepEqual(await actions(), []);
  rmSync(global, { recursive: true });
  assert.deepEqual(await actions(), ["manual"]);
});

test("omac: install and uninstall keep the read grant of a git clone of load-lock (#117)", async (t) => {
  const { home, ok, write, read } = sandbox(t);
  const [clone, worktree, global] = ["clone", "worktree", "global"].map((dir) => realpathSync(otherCopy(home, dir)));
  mkdirSync(join(clone, ".git"));
  writeFileSync(join(worktree, ".git"), "gitdir: elsewhere\n");
  const cli = (root: string) => join(root, "dist", "cli", "main.js");
  const linked = join(home, "node_modules", "@aron98", "load-lock");
  mkdirSync(dirname(linked), { recursive: true });
  symlinkSync(clone, linked);
  const theirs = [clone, worktree, linked];
  const reads = () => JSON.parse(read(PROFILE)).filesystem.read;

  for (const root of [global, clone]) {
    write(PROFILE, { filesystem: { read: theirs } });
    await ok(["install", "--harness", "omac"], cli(root));
    assert.deepEqual(reads(), root === global ? [...theirs, global] : theirs);
    await ok(["uninstall", "--harness", "omac"], cli(root));
    assert.deepEqual(JSON.parse(read(PROFILE)), { filesystem: { read: theirs } });
  }
});

test("codex: a config.toml with a bracket never closed above our table is refused, not given one more table (#89)", async (t) => {
  const { run, ok, write, read } = sandbox(t);
  const rel = ".codex/config.toml";
  await ok(["install", "--harness", "codex"]);
  const broken = `a = 1\nnotify = [\n  "x",\n\n${read(rel)}`;
  write(rel, broken);
  for (const cmd of [["install", "--harness", "codex"], ["uninstall", "--harness", "codex"], ["setup", "--yes"]]) {
    const r = await run(cmd);
    assert.equal(r.code, 65, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /the bracket opened on line 2 is never closed/);
    assert.equal(read(rel), broken);
  }
  write(rel, "notify = [\n");
  await ok(["uninstall", "--harness", "codex"]);
});
