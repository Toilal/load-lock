/**
 * Integration tests for issue #38:
 *  - `load-lock update`: classify-self (pure, planted layouts), registry
 *    check, --check exit codes, refusals (repo checkout, opencode cache),
 *    and a full apply+restart e2e against a planted npm-global copy
 *  - `service restart`: compositing the hardened stop + honest start,
 *    both phases reported, failures naming the phase
 *  - adapter-init drift notice: pure detectCliDrift with planted PATH
 *    copies, plus real MCP-server and OpenCode-plugin init e2e
 *
 * The npm registry is NEVER contacted and nothing is ever installed: npm
 * is stubbed via a fake `npm` first on PATH (reads STUB_* env vars), the
 * same inject/stub seam philosophy as src/shared/transport.ts. Real
 * daemons run in temp state dirs under LL_TEST_TMP — never the user's dir.
 *
 * Modeled after update.test.ts (issue #34).
 */
import {
  cliMainPath,
  type CliResult,
  daemonEnv,
  type DaemonHandle,
  delay,
  homeEnv,
  mcpMainPath,
  probe,
  runNode,
  setEnv,
  startDaemon,
  tempDir,
  testEnv,
  trackChild,
  until,
} from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { findInstalledCopies } from "../cli/copies.js";
import { classifySelf, copyRoots, planUpdate } from "../cli/update.js";
import { POLICY_BRIEF } from "../policy/text.js";
import { detectCliDrift } from "../shared/drift.js";
import { packageVersion } from "../shared/version.js";

const DIST_DIR = join(dirname(cliMainPath), "..");
const PLUGIN_DIST = join(DIST_DIR, "adapters", "opencode", "plugin.js");
const REPO_ROOT = join(DIST_DIR, "..");

/** Run the compiled CLI (or a planted copy of it) with an explicit env. */
function runCliEnv(env: Record<string, string>, args: string[], cliPath: string = cliMainPath, timeoutMs = 60_000): Promise<CliResult> {
  return runNode([cliPath, ...args], { env, timeoutMs });
}

/** Send a raw envelope line; resolve the first response (null on failure). */
function rawRequest(sockPath: string, envelope: Record<string, unknown>, timeoutMs = 3000): Promise<any | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const done = (v: any) => {
      if (settled) return;
      settled = true;
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
      resolve(v);
    };
    const s = connect(sockPath, () => {
      s.write(JSON.stringify(envelope) + "\n");
    });
    s.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      try {
        done(JSON.parse(buf.slice(0, idx)));
      } catch {
        done(null);
      }
    });
    s.on("error", () => done(null));
    setTimeout(() => done(null), timeoutMs).unref?.();
  });
}

/** Version-less hello (must never order a self-restart). */
const helloFrom = () => ({ id: 1, method: "hello", params: {} }) as Record<string, unknown>;

/** A fake `npm` first on PATH: view/root serve env vars, `i` writes a marker. */
function makeStubNpm(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  const script =
    "#!/bin/sh\n" +
    'case "$1" in\n' +
    "  view)\n" +
    '    [ -n "$STUB_FAIL" ] && exit 1\n' +
    '    echo "$STUB_VERSION"\n' +
    "    ;;\n" +
    "  root)\n" +
    '    echo "$STUB_ROOT"\n' +
    "    ;;\n" +
    "  i|install)\n" +
    '    echo "stubbed $*" > "$STUB_MARK" || exit 1\n' +
    '    echo "stub npm: installed $3"\n' +
    "    ;;\n" +
    "  *)\n" +
    "    exit 64\n" +
    "    ;;\n" +
    "esac\n";
  writeFileSync(join(binDir, "npm"), script);
  chmodSync(join(binDir, "npm"), 0o755);
}

/**
 * Plant a load-lock package copy (package.json + dist) at `dest` and return
 * its CLI entry path. The version is rewritten so `latest` can outrank it.
 */
function plantCopy(dest: string, version: string): string {
  mkdirSync(dest, { recursive: true });
  cpSync(DIST_DIR, join(dest, "dist"), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  pkg.version = version;
  writeFileSync(join(dest, "package.json"), JSON.stringify(pkg, null, 2));
  return join(dest, "dist", "cli", "main.js");
}

/** Plant a minimal load-lock package (just package.json + bin) for drift detection. */
function plantBinCopy(dest: string, version: string): string {
  mkdirSync(join(dest, "bin"), { recursive: true });
  writeFileSync(join(dest, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version }));
  writeFileSync(join(dest, "bin", "load-lock"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dest, "bin", "load-lock"), 0o755);
  return join(dest, "bin");
}

// --------------------------------------------------- classifySelf / planUpdate (pure)

test("classifySelf: bun global / npm global / opencode cache / repo / unknown", (t) => {
  const base = tempDir("classify-", t);
  const home = join(base, "home");
  const ctx = { home, npmGlobalRoot: join(base, "npm-root"), cacheRoot: join(base, "cache") };

  // bun global: under <home>/.bun/install/global/node_modules (default root)
  const bunRoot = classifySelf(join(home, ".bun", "install", "global", "node_modules", "@aron98", "load-lock"), ctx);
  assert.equal(bunRoot.kind, "bun-global");

  // npm global: under the given `npm root -g`
  const npmRoot = classifySelf(join(base, "npm-root", "@aron98", "load-lock"), ctx);
  assert.equal(npmRoot.kind, "npm-global");

  // opencode cache copy: under <cacheRoot>/opencode/npm/...
  const cache = classifySelf(
    join(base, "cache", "opencode", "npm", "@aron98/load-lock@latest", "123", "node_modules", "@aron98", "load-lock"),
    ctx,
  );
  assert.equal(cache.kind, "opencode-cache");
  // OpenCode 1.x layouts under the same cache dir (issue #115)
  for (const rel of [["packages", "@aron98_load-lock@1.0.0"], []]) {
    const v1 = classifySelf(join(base, "cache", "opencode", ...rel, "node_modules", "@aron98", "load-lock"), ctx);
    assert.equal(v1.kind, "opencode-cache", rel.join("/"));
  }

  // repo checkout: a .git above the package root (planted, like the real walk)
  mkdirSync(join(base, "repo", "pkg"), { recursive: true });
  mkdirSync(join(base, "repo", ".git"), { recursive: true });
  const repo = classifySelf(join(base, "repo", "pkg"), ctx);
  assert.equal(repo.kind, "repo-checkout");
  assert.ok(repo.detail.includes("git"), "detail names git");

  // a node_modules below the .git: installed there, as under ~/.nvm (#163)
  const installed = classifySelf(join(base, "repo", "lib", "node_modules", "@aron98", "load-lock"), { ...ctx, npmGlobalRoot: null });
  assert.equal(installed.kind, "unknown");
  assert.match((planUpdate(installed) as { remedy: string }).remedy, /npm i -g @aron98\/load-lock@latest/);

  // unknown: nothing matches and no .git above (temp dirs under TMP_BASE)
  let hasGitAbove = false;
  for (let dir = base; ; ) {
    if (existsSync(join(dir, ".git"))) {
      hasGitAbove = true;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (hasGitAbove) {
    t.skip("an ancestor of the temp dir contains .git — cannot test the unknown location honestly here");
    return;
  }
  const unknown = classifySelf(join(base, "loose"), ctx);
  assert.equal(unknown.kind, "unknown");
});

test("planUpdate: install argvs for bun/npm; honest refusals otherwise", () => {
  const mk = (kind: any, path = "/x") => ({ kind, path, detail: "" }) as any;
  const bun = planUpdate(mk("bun-global"));
  assert.equal(bun.action, "install");
  assert.deepEqual(bun.argv, ["bun", "i", "-g", "@aron98/load-lock@latest"]);

  const npm = planUpdate(mk("npm-global"));
  assert.equal(npm.action, "install");
  assert.deepEqual(npm.argv, ["npm", "i", "-g", "@aron98/load-lock@latest"]);

  const cache = planUpdate(mk("opencode-cache"));
  assert.equal(cache.action, "refuse");
  assert.ok(cache.reason.includes("opencode"), "cache refusal explains opencode manages it");

  const repo = planUpdate(mk("repo-checkout"));
  assert.equal(repo.action, "refuse");
  assert.ok(repo.reason.includes("git"), "repo refusal points at the git workflow");

  const unknown = planUpdate(mk("unknown"));
  assert.equal(unknown.action, "refuse");
  assert.ok(unknown.reason.includes("cannot tell"), "unknown refusal admits it cannot tell");
});

test("classifySelf + planUpdate: npx-cache copy refuses, naming the pin (issue #57)", (t) => {
  const base = tempDir("classify-npx-", t);
  const npxRoot = join(base, "home", ".npm", "_npx");
  const ctx = { home: join(base, "home"), npmGlobalRoot: join(base, "npm-root"), cacheRoot: join(base, "cache"), npxRoot };
  const loc = classifySelf(join(npxRoot, "0123abcd", "node_modules", "@aron98", "load-lock"), ctx);
  assert.equal(loc.kind, "npx-cache");
  const plan = planUpdate(loc);
  assert.equal(plan.action, "refuse");
  assert.ok(plan.action === "refuse" && plan.reason.includes("npx cache"), "refusal names the npx cache");
  assert.ok(plan.action === "refuse" && plan.reason.includes("pinned version"), "refusal says to bump the pin");
  // A sibling of the npx root is not misclassified.
  assert.notEqual(classifySelf(join(base, "home", ".npm", "_npx-other", "x"), ctx).kind, "npx-cache");
});

test("update: with an empty HOME, a copy is looked for in the home of the user database (#160)", (t) => {
  setEnv({ HOME: "" }, t);
  const { homedir } = userInfo();
  const ctx = { ...copyRoots("linux", { HOME: "" }), npmGlobalRoot: null };
  assert.deepEqual([ctx.home, ctx.cacheRoot, ctx.npxRoot], [homedir, join(homedir, ".cache"), join(homedir, ".npm", "_npx")]);
  const kinds = [[".bun", "install", "global"], [".npm", "_npx", "0123abcd"], [".cache", "opencode"]].map(
    (dir) => classifySelf(join(homedir, ...dir, "node_modules", "@aron98", "load-lock"), ctx).kind,
  );
  assert.deepEqual(kinds, ["bun-global", "npx-cache", "opencode-cache"]);
});

// --------------------------------------------------------- detectCliDrift (pure)

test("detectCliDrift: older PATH copy -> one notice with the exact command", (t) => {
  const base = tempDir("drift-", t);
  const binDir = plantBinCopy(join(base, "copy"), "0.9.0");
  const d = detectCliDrift("9.9.9", { PATH: binDir }, "linux");
  assert.ok(d, "older PATH copy is drift");
  assert.equal(d!.cliVersion, "0.9.0");
  assert.equal(d!.ownVersion, "9.9.9");
  assert.ok(d!.message.includes("load-lock update"), "notice names the exact command");
  assert.ok(d!.message.includes("0.9.0"), "notice names the old version");
  assert.ok(d!.message.includes("auto-install"), "notice states nothing is auto-installed");
});

test("npm's Windows layout, the shim next to node_modules: doctor lists the copy and the drift notice names it (#136)", (t) => {
  const prefix = realpathSync(tempDir("drift-win-", t));
  const pkg = join(prefix, "node_modules", "@aron98", "load-lock");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version: "0.9.0" }));
  writeFileSync(join(prefix, "load-lock.cmd"), "@echo off\r\n");
  writeFileSync(join(prefix, "load-lock"), "#!/bin/sh\n");
  const env = { PATH: prefix };
  const onPath = (platform: NodeJS.Platform) => findInstalledCopies(platform, env).filter((copy) => copy.source === "path");
  assert.deepEqual(onPath("win32"), [{ source: "path", path: pkg, version: "0.9.0" }]);
  const drift = detectCliDrift("9.9.9", env, "win32");
  assert.deepEqual([drift?.cliPath, drift?.cliVersion], [pkg, "0.9.0"]);
  assert.match(drift!.message, /v0\.9\.0/);

  assert.deepEqual(onPath("linux"), []);
  assert.equal(detectCliDrift("9.9.9", env, "linux"), null);
});

test("detectCliDrift: newer npx-cache copy vs older PATH CLI -> notice names the npx copy (issue #57)", (t) => {
  const base = tempDir("drift-npx-", t);
  const binDir = plantBinCopy(join(base, "copy"), "0.9.0");
  const cache = join(base, "npm-cache");
  const ownPath = join(cache, "_npx", "0123abcd", "node_modules", "@aron98", "load-lock");
  const d = detectCliDrift("9.9.9", { PATH: binDir, npm_config_cache: cache }, "linux", ownPath);
  assert.ok(d, "older PATH CLI is drift");
  assert.equal(d!.ownSource, "npx-cache");
  assert.ok(d!.message.includes("npx"), `notice names the npx copy: ${d!.message}`);
  assert.ok(d!.message.includes("load-lock update"), "notice names the exact command");
  mkdirSync(ownPath, { recursive: true });
  symlinkSync(cache, join(base, "linked-cache"));
  const linked = detectCliDrift("9.9.9", { PATH: binDir, npm_config_cache: join(base, "linked-cache") }, "linux", realpathSync(ownPath));
  assert.equal(linked!.ownSource, "npx-cache", "a cache behind a link (#200)");
  // The same skew from a non-npx copy keeps the adapter wording.
  const other = detectCliDrift("9.9.9", { PATH: binDir, npm_config_cache: cache }, "linux", join(base, "elsewhere"));
  assert.equal(other!.ownSource, "adapter");
  assert.ok(!other!.message.includes("npx"));
});

test("detectCliDrift: a server that npx started, its own node_modules/.bin first on PATH, names the global CLI (#162)", (t) => {
  const base = realpathSync(tempDir("drift-npx-path-", t));
  const cache = join(base, "npm-cache");
  const modules = join(cache, "_npx", "0123abcd", "node_modules");
  const ownPath = join(modules, "@aron98", "load-lock");
  const ownBin = plantBinCopy(ownPath, "9.9.9");
  mkdirSync(join(modules, ".bin"));
  symlinkSync(join(ownBin, "load-lock"), join(modules, ".bin", "load-lock"));
  symlinkSync(join(modules, ".bin"), join(base, "linked-bin"));
  const globalBin = plantBinCopy(join(base, "global"), "0.9.0");
  const drift = (...path: string[]) => detectCliDrift("9.9.9", { PATH: path.join(":"), npm_config_cache: cache }, "linux", ownPath);

  for (const local of [join(modules, ".bin"), join(base, "linked-bin")]) {
    const d = drift(local, globalBin);
    assert.deepEqual([d?.cliPath, d?.cliVersion, d?.ownSource], [join(base, "global"), "0.9.0", "npx-cache"], local);
    assert.match(d!.message, /installed CLI \(v0\.9\.0\)/);
    assert.equal(drift(local), null, "no installed CLI");
  }
});

test("detectCliDrift: same/newer PATH copy, no PATH entry, foreign bin -> no drift", (t) => {
  const base = tempDir("nodrift-", t);
  const same = plantBinCopy(join(base, "same"), "9.9.9");
  assert.equal(detectCliDrift("9.9.9", { PATH: same }, "linux"), null, "same version is not drift");

  const newer = plantBinCopy(join(base, "newer"), "99.0.0");
  assert.equal(detectCliDrift("9.9.9", { PATH: newer }, "linux"), null, "newer PATH CLI is not drift");

  assert.equal(detectCliDrift("9.9.9", { PATH: "" }, "linux"), null, "no PATH entry -> nothing to compare");

  // A load-lock bin with no enclosing @aron98/load-lock package.json
  // cannot be compared honestly -> no drift, no crash.
  mkdirSync(join(base, "bare"), { recursive: true });
  writeFileSync(join(base, "bare", "load-lock"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(base, "bare", "load-lock"), 0o755);
  assert.equal(detectCliDrift("9.9.9", { PATH: join(base, "bare") }, "linux"), null, "foreign bin -> null, never throws");
});

// ----------------------------------------------------------------- version flag

test("cli: --version flag and `version` command print this copy's version", async () => {
  const r1 = await runCliEnv(testEnv(), ["--version"]);
  assert.equal(r1.code, 0);
  assert.equal(r1.stdout.trim(), packageVersion());

  const r2 = await runCliEnv(testEnv(), ["version"]);
  assert.equal(r2.code, 0);
  assert.equal(r2.stdout.trim(), packageVersion());
});

// ------------------------------------------------------------- update (repo copy)

test("update --check: repo checkout refuses honestly (exit 1, reason names git)", async (t) => {
  const base = tempDir("upd-repo-", t);
  makeStubNpm(join(base, "bin"));
  const env = testEnv({
    PATH: join(base, "bin") + ":" + (process.env.PATH ?? ""),
    STUB_VERSION: "9.9.9",
    STUB_ROOT: join(base, "no-such-npm-root"),
  });
  const r = await runCliEnv(env, ["update", "--check", "--json"]);
  assert.equal(r.code, 1, "an update exists; this copy just cannot self-apply it");
  const report = JSON.parse(r.stdout);
  assert.equal(report.state, "refused");
  assert.equal(report.current_version, packageVersion());
  assert.equal(report.latest_version, "9.9.9");
  assert.ok(report.reason.includes("git"), "refusal points at the git workflow");
});

test("update: registry unreachable -> exit 70 with an honest message", async (t) => {
  const base = tempDir("upd-fail-", t);
  makeStubNpm(join(base, "bin"));
  const env = testEnv({
    PATH: join(base, "bin") + ":" + (process.env.PATH ?? ""),
    STUB_FAIL: "1",
    STUB_ROOT: join(base, "no-such-npm-root"),
  });
  const r = await runCliEnv(env, ["update", "--check"]);
  assert.equal(r.code, 70);
  assert.ok(r.stderr.includes("npm view"), "failure names the registry check");
});

test("update --check: up to date -> exit 0", async (t) => {
  const base = tempDir("upd-uptodate-", t);
  makeStubNpm(join(base, "bin"));
  const env = testEnv({
    PATH: join(base, "bin") + ":" + (process.env.PATH ?? ""),
    STUB_VERSION: packageVersion(),
    STUB_ROOT: join(base, "no-such-npm-root"),
  });
  const r = await runCliEnv(env, ["update", "--check", "--json"]);
  assert.equal(r.code, 0);
  const report = JSON.parse(r.stdout);
  assert.equal(report.state, "up-to-date");
  assert.equal(report.latest_version, packageVersion());
});

// ------------------------------------------------------- update (planted npm copy)

test("update --check: npm-global copy reports update-available, touches nothing", async (t) => {
  const base = tempDir("upd-check-", t);
  let d: DaemonHandle | null = null;
  try {
    const plantedCli = plantCopy(join(base, "nglobal", "node_modules", "@aron98", "load-lock"), packageVersion());
    makeStubNpm(join(base, "bin"));
    const mark = join(base, "marker");
    d = await startDaemon(t);
    const oldPid = d.child.pid!;
    const env = {
      ...d.env,
      PATH: join(base, "bin") + ":" + (process.env.PATH ?? ""),
      STUB_VERSION: "9.9.9",
      STUB_ROOT: join(base, "nglobal", "node_modules"),
      STUB_MARK: mark,
    };
    const r = await runCliEnv(env, ["update", "--check", "--json"], plantedCli);
    assert.equal(r.code, 1, "--check signals update-available");
    const report = JSON.parse(r.stdout);
    assert.equal(report.state, "update-available");
    assert.equal(report.location.kind, "npm-global");
    assert.deepEqual(report.command, ["npm", "i", "-g", "@aron98/load-lock@latest"]);
    assert.ok(!existsSync(mark), "dry run installs nothing");
    // daemon untouched: same pid, still answering
    const h = await rawRequest(d.sock, helloFrom());
    assert.ok(h && h.ok, "daemon still answering");
    assert.equal(h.result.pid, oldPid, "daemon was not restarted by a dry run");
  } finally {
    await d?.stop();
  }
});

test("update --check: a global root whose accented letter comes in two chunks, the last one after npm's exit, is recognised (#50)", async (t) => {
  const base = tempDir("upd-utf8-", t);
  const plantedCli = plantCopy(join(base, "café", "node_modules", "@aron98", "load-lock"), packageVersion());
  const binDir = join(base, "bin");
  mkdirSync(binDir);
  writeFileSync(
    join(binDir, "npm"),
    `#!/bin/sh\n[ "$1" = view ] && echo 9.9.9 && exit\nprintf '%s/caf\\303' "$STUB_BASE"; (sleep 0.2; printf '\\251/node_modules\\n') &\n`,
    { mode: 0o755 },
  );
  const d = await startDaemon(t);
  const env = { ...d.env, PATH: binDir + ":" + (process.env.PATH ?? ""), STUB_BASE: base };
  const r = await runCliEnv(env, ["update", "--check", "--json"], plantedCli);
  assert.equal(JSON.parse(r.stdout).location.kind, "npm-global");
});

test("update check: refused as a word, nothing is installed nor restarted", async (t) => {
  const base = tempDir("upd-word-", t);
  const root = join(base, "nglobal", "node_modules");
  const plantedCli = plantCopy(join(root, "@aron98", "load-lock"), packageVersion());
  makeStubNpm(join(base, "bin"));
  const mark = join(base, "marker");
  const d = await startDaemon(t);
  const env = { ...d.env, PATH: join(base, "bin") + ":" + (process.env.PATH ?? ""), STUB_VERSION: "9.9.9", STUB_ROOT: root, STUB_MARK: mark };
  const r = await runCliEnv(env, ["update", "check"], plantedCli);
  assert.ok(!existsSync(mark), "nothing is installed");
  assert.deepEqual([r.code, r.stdout], [64, ""]);
  assert.match(r.stderr, /update: unexpected word "check" — did you mean --check\?/);
  assert.equal((await rawRequest(d.sock, helloFrom()))?.result.pid, d.child.pid, "the daemon still runs");
});

test("update: npm-global apply installs via the stub and restarts the service", async (t) => {
  const base = tempDir("upd-apply-", t);
  let d: DaemonHandle | null = null;
  try {
    const plantedCli = plantCopy(join(base, "nglobal", "node_modules", "@aron98", "load-lock"), packageVersion());
    makeStubNpm(join(base, "bin"));
    const mark = join(base, "marker");
    d = await startDaemon(t);
    const oldPid = d.child.pid!;
    const env = {
      ...d.env,
      PATH: join(base, "bin") + ":" + (process.env.PATH ?? ""),
      STUB_VERSION: "9.9.9",
      STUB_ROOT: join(base, "nglobal", "node_modules"),
      STUB_MARK: mark,
    };
    const r = await runCliEnv(env, ["update", "--json"], plantedCli);
    assert.equal(r.code, 0, `update should succeed; stderr: ${r.stderr}`);
    assert.ok(existsSync(mark), "the detected package manager ran (stubbed)");
    const report = JSON.parse(r.stdout); // one document, nothing of the package manager beside it
    assert.deepEqual([report.state, report.restarted], ["updated", true]);
    assert.match(report.restart.stop, /stopped/, "stop phase reported");
    assert.match(report.restart.start, /started, running on pid/, "start phase reported");
    assert.match(r.stderr, /updating v[^]*stub npm: installed @aron98/, "the progress is on stderr");
    // the restarted daemon answers on the same socket with a fresh pid
    let newPid = 0;
    const deadline = Date.now() + 15_000;
    for (;;) {
      const h = await rawRequest(d.sock, helloFrom());
      if (h && h.ok && h.result.pid !== oldPid) {
        newPid = h.result.pid;
        break;
      }
      if (Date.now() > deadline) assert.fail("restarted daemon did not answer");
      await delay(200);
    }
    assert.notEqual(newPid, oldPid);
    assert.ok(newPid > 0);
  } finally {
    await d?.stop();
  }
});

/** A `node` of its own, and beside it the npm of the Windows installer: a script that Node runs, in place of `npm.cmd`. */
function plantWindowsNode(dir: string): string {
  const bin = join(dir, "node_modules", "npm", "bin");
  mkdirSync(bin, { recursive: true });
  const execPath = join(dir, "node.exe");
  writeFileSync(execPath, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  writeFileSync(
    join(bin, "npm-cli.js"),
    `const args = process.argv.slice(2);
require("node:fs").appendFileSync(process.env.STUB_MARK, args.join(" ") + "\\n");
if (args[0] === "view") console.log(process.env.STUB_VERSION);
if (args[0] === "root") console.log(process.env.STUB_ROOT);
`,
  );
  return execPath;
}

/** `load-lock update` of a planted copy, as on Windows with that node, and no `npm` that a spawn finds. */
function updateOnWindows(base: string, copy: string, execPath: string, env: Record<string, string>, check = false): Promise<CliResult> {
  const script = `
    const [url, execPath, check] = process.argv.slice(1);
    const { updateCommand } = await import(url);
    process.exitCode = await updateCommand({ check: check === "true", json: true }, { platform: "win32", execPath });
  `;
  const url = pathToFileURL(join(copy, "dist", "cli", "update.js")).href;
  mkdirSync(join(base, "no-npm"), { recursive: true });
  return runNode(["--input-type=module", "-e", script, url, execPath, String(check)], { env: { ...env, PATH: join(base, "no-npm") } });
}

test("update: on Windows, npm is started through its npm-cli.js, to ask and to install (#163)", async (t) => {
  const base = realpathSync(tempDir("upd-win-", t));
  const root = join(base, "nglobal", "node_modules");
  const copy = join(root, "@aron98", "load-lock");
  plantCopy(copy, packageVersion());
  const execPath = plantWindowsNode(join(base, "node js"));
  const mark = join(base, "marker");
  const d = await startDaemon(t);
  const env = { ...d.env, STUB_VERSION: "9.9.9", STUB_ROOT: root, STUB_MARK: mark };
  const r = await updateOnWindows(base, copy, execPath, env);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.deepEqual([report.state, report.to, report.location.kind, report.restarted], ["updated", "9.9.9", "npm-global", true]);
  assert.deepEqual(readFileSync(mark, "utf8").trim().split("\n"), ["root -g", "view @aron98/load-lock version", "i -g @aron98/load-lock@latest"]);
});

test("update: when npm is not found, says so with the command to run by hand, and blames no registry (#163)", async (t) => {
  const base = realpathSync(tempDir("upd-nonpm-", t));
  const copy = join(base, "nglobal", "node_modules", "@aron98", "load-lock");
  const cli = plantCopy(copy, packageVersion());
  const env = testEnv({ PATH: join(base, "no-npm") });
  const execPath = join(base, "node.exe");
  const runs = {
    windows: await updateOnWindows(base, copy, execPath, env),
    "windows --check": await updateOnWindows(base, copy, execPath, env, true),
    posix: await runCliEnv(env, ["update"], cli),
  };
  for (const [name, r] of Object.entries(runs)) {
    assert.deepEqual([r.code, r.stdout], [70, ""], name);
    assert.match(r.stderr, /npm was not found/, name);
    assert.match(r.stderr, /npm i -g @aron98\/load-lock@latest/, name);
    assert.doesNotMatch(r.stderr, /registry/, name);
  }
});

test("update: run from a planted npx-cache copy refuses with a clear message (issue #57)", async (t) => {
  const base = tempDir("upd-npx-", t);
  const home = join(base, "home");
  const plantedCli = plantCopy(join(home, ".npm", "_npx", "0123abcd", "node_modules", "@aron98", "load-lock"), packageVersion());
  makeStubNpm(join(base, "bin"));
  const mark = join(base, "marker");
  const env = homeEnv(home, {
    PATH: join(base, "bin") + ":" + (process.env.PATH ?? ""),
    STUB_VERSION: "9.9.9",
    STUB_ROOT: join(base, "no-such-npm-root"),
    STUB_MARK: mark,
  });

  const check = await runCliEnv(env, ["update", "--check", "--json"], plantedCli);
  assert.equal(check.code, 1, `an update exists; this copy cannot self-apply it; stderr: ${check.stderr}`);
  const report = JSON.parse(check.stdout);
  assert.equal(report.state, "refused");
  assert.equal(report.location.kind, "npx-cache");
  assert.ok(report.reason.includes("npx cache") && report.reason.includes("pinned version"), report.reason);

  const apply = await runCliEnv(env, ["update"], plantedCli);
  assert.equal(apply.code, 70, "refusal in apply mode is a failure exit");
  assert.ok(apply.stderr.includes("update refused") && apply.stderr.includes("npx cache"), apply.stderr);
  assert.equal(apply.stdout, "", "the reason is said once");
  assert.match(report.next_action, /^bump the pinned version/);
  assert.ok(!existsSync(mark), "no package manager ran");
});

test("update: run from a planted opencode-cache copy under ~/.cache refuses (issue #115)", async (t) => {
  const base = tempDir("upd-oc-", t);
  const home = join(base, "home");
  // OpenCode 2.x layout under ~/.cache, where it caches on macOS too.
  const plantedCli = plantCopy(
    join(home, ".cache", "opencode", "npm", "@aron98", "load-lock@1.0.0", "1700000000000", "node_modules", "@aron98", "load-lock"),
    packageVersion(),
  );
  makeStubNpm(join(base, "bin"));
  const mark = join(base, "marker");
  const env = homeEnv(home, {
    PATH: join(base, "bin") + ":" + (process.env.PATH ?? ""),
    STUB_VERSION: "9.9.9",
    STUB_ROOT: join(base, "no-such-npm-root"),
    STUB_MARK: mark,
  });

  const check = await runCliEnv(env, ["update", "--check", "--json"], plantedCli);
  assert.equal(check.code, 1, `an update exists; this copy cannot self-apply it; stderr: ${check.stderr}`);
  const report = JSON.parse(check.stdout);
  assert.equal(report.state, "refused");
  assert.equal(report.location.kind, "opencode-cache", JSON.stringify(report.location));

  const apply = await runCliEnv(env, ["update"], plantedCli);
  assert.equal(apply.code, 70, "refusal in apply mode is a failure exit");
  assert.ok(apply.stderr.includes("update refused") && apply.stderr.includes("opencode"), apply.stderr);
  assert.ok(!existsSync(mark), "no package manager ran");
});

// ------------------------------------------------------------- service restart

test("service restart: running daemon -> stop + start, new daemon answers", async (t) => {
  const d = await startDaemon(t);
  try {
    const oldPid = d.child.pid!;
    const r = await runCliEnv(d.env, ["service", "restart"]);
    assert.equal(r.code, 0, `restart should succeed; stderr: ${r.stderr}`);
    assert.match(r.stdout, /stopped/);
    assert.match(r.stdout, /running on pid/);
    let newPid = 0;
    const deadline = Date.now() + 15_000;
    for (;;) {
      const h = await rawRequest(d.sock, helloFrom());
      if (h && h.ok && h.result.pid !== oldPid) {
        newPid = h.result.pid;
        break;
      }
      if (Date.now() > deadline) assert.fail("restarted daemon did not answer");
      await delay(200);
    }
    assert.notEqual(newPid, oldPid);
  } finally {
    await d.stop();
  }
});

test("service restart: nothing running -> stop reports honestly, start spawns fresh", async (t) => {
  const dir = tempDir("restart-empty-", t);
  const sock = join(dir, "daemon.sock");
  const env = daemonEnv(dir);
  const r = await runCliEnv(env, ["service", "restart"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /no running daemon found/);
  assert.match(r.stdout, /running on pid/);
  assert.ok(await probe(sock), "fresh daemon is answering");
});

test("service restart: unidentifiable socket owner -> exit 70 naming the STOP phase", async (t) => {
  const dir = tempDir("restart-hung-", t);
  const sock = join(dir, "daemon.sock");
  // A fake "hung daemon": accepts connections, never answers, and writes
  // no daemon.json — so stop cannot identify a pid to signal.
  const script = `const net = require("node:net"); net.createServer(() => {}).listen(${JSON.stringify(sock)});`;
  const child = trackChild(spawn(process.execPath, ["-e", script], { stdio: "ignore" }), t);
  try {
    await until("fake hung daemon listens", () => probe(sock));
    const env = daemonEnv(dir);
    const r = await runCliEnv(env, ["service", "restart"], cliMainPath, 30_000);
    assert.equal(r.code, 70);
    assert.match(r.stderr, /STOP phase/, "failure names the failed phase");
  } finally {
    child.kill("SIGKILL");
  }
});

// ------------------------------------------------------- adapter-init drift (MCP)

test("mcp init: older PATH CLI -> drift notice in stderr and initialize instructions", async (t) => {
  const base = tempDir("drift-mcp-", t);
  const binDir = plantBinCopy(join(base, "copy"), "0.9.0");
  const env = daemonEnv(join(base, "state"));
  env.PATH = binDir + ":" + (env.PATH ?? "");
  const child = trackChild(spawn(process.execPath, [mcpMainPath], { env, stdio: ["pipe", "pipe", "pipe"] }), t);
  let stderr = "";
  child.stderr!.on("data", (b) => (stderr += b));
  const resp = await new Promise<any>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("mcp server did not answer initialize")), 15_000);
    child.stdout!.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buf.slice(0, idx)));
      } catch (e) {
        reject(e);
      }
    });
    child.once("exit", () => reject(new Error("mcp server exited before answering")));
    child.stdin!.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      }) + "\n",
    );
  });
  assert.ok(resp.result, `initialize succeeded: ${JSON.stringify(resp)}`);
  assert.equal(resp.error, undefined, `initialize had no error: ${JSON.stringify(resp)}`);
  const instructions = resp.result?.instructions ?? "";
  assert.ok(instructions.includes("load-lock update"), "instructions carry the drift notice with the exact command");
  await until("stderr carries the drift notice at init", () => stderr.includes("load-lock update"));
});

// ---------------------------------------------------- adapter-init drift (plugin)

test("plugin init: older PATH CLI -> drift notice on stderr and in injected context", async (t) => {
  const base = tempDir("drift-plugin-", t);
  const binDir = plantBinCopy(join(base, "copy"), "0.9.0");
  // Child harness: load the real plugin, run setup with a fake ctx that
  // records the context hook, then invoke it and print the injected text.
  const script =
    "const hooks = {};\n" +
    "const ctx = {\n" +
    "  location: { directory: process.cwd() },\n" +
    "  tool: { transform(cb) { cb({ namespace() {}, add() {} }); } },\n" +
    "  skill: { transform(cb) { cb({ add() {} }); } },\n" +
    "  session: { hook(n, cb) { (hooks[n] ??= []).push(cb); }, synthetic() {} },\n" +
    "};\n" +
    `const mod = await import(${JSON.stringify(PLUGIN_DIST)});\n` +
    "const cleanup = await mod.default.setup(ctx);\n" +
    "const cbs = hooks['context'] ?? [];\n" +
    "if (!cbs.length) { process.stderr.write('NO_CONTEXT_HOOK\\n'); process.exit(1); }\n" +
    "const event = { system: [] };\n" +
    "await cbs[0](event);\n" +
    "process.stdout.write(JSON.stringify(event.system));\n" +
    "if (typeof cleanup === 'function') cleanup();\n" +
    "process.exit(0);\n";
  const scriptPath = join(base, "child.mjs");
  writeFileSync(scriptPath, script);
  const env = testEnv({
    PATH: binDir + ":" + (process.env.PATH ?? ""),
    LOAD_LOCK_STATE_DIR: join(base, "state"),
    LOAD_LOCK_SOCKET: join(base, "state", "daemon.sock"),
    LOAD_LOCK_NO_SPAWN: "1",
  });
  const r = await runNode([scriptPath], { env });
  assert.equal(r.code, 0, `plugin child failed; stderr: ${r.stderr}`);
  const system = JSON.parse(r.stdout);
  assert.ok(Array.isArray(system) && system.length > 0, "context hook pushed a system message");
  const text = system.map((m: any) => m.text).join("\n");
  assert.ok(text.startsWith(POLICY_BRIEF), "policy brief is present");
  assert.ok(text.includes("load-lock update"), "injected context carries the drift notice");
  assert.ok(r.stderr.includes("load-lock update"), "stderr carries the drift notice at init");
  assert.ok(r.stderr.includes("adapter copy"), "notice identifies which copy is newer");
});
