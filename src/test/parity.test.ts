/**
 * What the launcher and the Hermes plugin copy from src/shared/, on the cases
 * of parity-cases.json. `src/test/hermes/test_parity.py` runs the same ones on
 * the Python copy. In them, `~` is the home the user database gives.
 */
import { onCleanup, tempDir } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { npmCommand } from "../cli/update.js";
import { resolveStateDir } from "../shared/transport.js";
import { compareVersions } from "../shared/version.js";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const launcher = await import(pathToFileURL(join(REPO_ROOT, "plugins", "claude-code", "scripts", "load-lock.mjs")).href);
const cases = JSON.parse(readFileSync(join(REPO_ROOT, "src", "test", "parity-cases.json"), "utf8")) as {
  versions: [string, string, number][];
  stateDirs: [NodeJS.ProcessEnv, string][];
  knownCopies: { runtimes: string[]; daemon: string | null; found: string | null }[];
};

for (const [name, compare] of [["shared", compareVersions], ["launcher", launcher.compareVersions]] as const) {
  test(`compareVersions, ${name}: the order of semver, prereleases included`, () => {
    for (const [a, b, order] of cases.versions) {
      assert.equal(compare(a, b), order, `${a} / ${b}`);
      assert.equal(compare(b, a), order === 0 ? 0 : -order, `${b} / ${a}`);
    }
  });
}

test("the state dir is the same for the clients and the launcher", { skip: process.platform === "win32" }, (t) => {
  const { HOME } = process.env;
  onCleanup(t, () => (process.env.HOME = HOME));
  for (const [env, expected] of cases.stateDirs) {
    if (env.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = env.HOME;
    const dir = expected.replace("~", userInfo().homedir);
    assert.equal(resolveStateDir("linux", env), dir);
    assert.equal(launcher.stateDir(env, "linux"), dir);
  }
});

test("on Windows, load-lock update finds npm where the launcher finds npx (#163)", (t) => {
  for (const modules of [["node_modules"], ["..", "lib", "node_modules"], null]) {
    const dir = tempDir("ll-parity-npm-", t);
    const execPath = join(dir, "bin", "node.exe");
    const npm = modules && join(dir, "bin", ...modules, "npm", "bin");
    if (npm) {
      mkdirSync(npm, { recursive: true });
      for (const cli of ["npm-cli.js", "npx-cli.js"]) writeFileSync(join(npm, cli), "");
    }
    const npx = launcher.npxCommand({}, "win32", execPath);
    assert.deepEqual([npx.command, ...npx.args], npm ? [execPath, join(npm, "npx-cli.js")] : ["npx.cmd"]);
    assert.deepEqual(npmCommand({ platform: "win32", execPath }), npm ? [execPath, join(npm, "npm-cli.js")] : null);
  }
  assert.deepEqual(npmCommand({ platform: "linux", execPath: "/usr/bin/node" }), ["npm"]);
});

test("the launcher takes the newest copy the state dir knows", (t) => {
  for (const { runtimes, daemon, found } of cases.knownCopies) {
    const dir = tempDir("ll-parity-", t);
    const plant = (version: string) => {
      const root = join(dir, version);
      mkdirSync(join(root, "dist", "cli"), { recursive: true });
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@aron98/load-lock", version }));
      writeFileSync(join(root, "dist", "cli", "main.js"), "");
      return root;
    };
    writeFileSync(join(dir, "runtimes.json"), JSON.stringify({ formatVersion: 1, copies: runtimes.map((version) => ({ path: plant(version) })) }));
    if (daemon) writeFileSync(join(dir, "daemon.json"), JSON.stringify({ formatVersion: 1, packageRoot: plant(daemon) }));
    const copy = launcher.stateCopy({ LOAD_LOCK_STATE_DIR: dir }, process.platform, "dist/cli/main.js");
    assert.equal(copy?.version ?? null, found, JSON.stringify({ runtimes, daemon }));
  }
});
