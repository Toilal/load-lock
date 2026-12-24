/**
 * Tests for the tarball's npm-shrinkwrap.json (issue #103):
 * scripts/shrinkwrap.mjs derives it from package-lock.json at prepack.
 * Light: no daemon, files only (planted temp roots + this repo's lock).
 */
import { tempDir } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "shrinkwrap.mjs");

interface ShrinkwrapModule {
  deriveShrinkwrap(root?: string): string;
}
const sw = (await import(pathToFileURL(SCRIPT).href)) as ShrinkwrapModule;

type Json = Record<string, unknown>;

function plant(pkg: Json, lock: Json): string {
  const root = tempDir("ll-shrinkwrap-");
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  writeFileSync(join(root, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");
  return root;
}

const PKG = {
  name: "demo",
  version: "1.0.0",
  dependencies: { zod: "^3.24.0" },
  devDependencies: { typescript: "^5.9.0" },
};

function lockFor(pkg: Json): Json {
  const { name, version, dependencies, devDependencies } = pkg;
  return {
    name,
    version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name, version, dependencies, devDependencies },
      "node_modules/zod": {
        version: "3.24.0",
        dependencies: { nested: "^1.0.0" },
        optionalDependencies: { fsevents: "^2.0.0", "not-locked": "^1.0.0" },
        peerDependencies: { peer: "*", "only-dev": "*" },
        peerDependenciesMeta: { "only-dev": { optional: true } },
      },
      "node_modules/zod/node_modules/nested": { version: "1.0.0", dependencies: { shared: "*" } },
      "node_modules/nested": { version: "2.0.0", dev: true },
      "node_modules/shared": { version: "1.0.0" },
      "node_modules/peer": { version: "1.0.0", peer: true },
      "node_modules/typescript": { version: "5.9.3", devOptional: true },
      "node_modules/only-dev": { version: "1.0.0", dev: true },
      "node_modules/fsevents": { version: "2.3.3", devOptional: true },
      "node_modules/orphan": { version: "1.0.0", optional: true },
    },
  };
}

test("shrinkwrap: keeps what production dependencies reach, whatever the flags of the lock", () => {
  const root = plant(PKG, lockFor(PKG));
  const out = JSON.parse(sw.deriveShrinkwrap(root)) as { packages: Json; version: string };
  assert.deepEqual(Object.keys(out.packages).sort(), [
    "",
    "node_modules/fsevents",
    "node_modules/peer",
    "node_modules/shared",
    "node_modules/zod",
    "node_modules/zod/node_modules/nested",
  ]);
  assert.equal(out.version, "1.0.0");
});

test("shrinkwrap: a production dependency missing from the lock is refused", () => {
  const lock = lockFor(PKG);
  delete (lock.packages as Json)["node_modules/shared"];
  assert.throws(() => sw.deriveShrinkwrap(plant(PKG, lock)), /zod\/node_modules\/nested needs shared, which is not locked/);
});

test("shrinkwrap --check: fails without a shrinkwrap, on a stale one and on a package production does not reach", () => {
  const root = realpathSync(plant(PKG, lockFor(PKG)));
  mkdirSync(join(root, "scripts"));
  cpSync(SCRIPT, join(root, "scripts", "shrinkwrap.mjs"));
  mkdirSync(join(root, "package"));
  cpSync(join(root, "package.json"), join(root, "package", "package.json"));

  const check = (shrinkwrap?: string) => {
    if (shrinkwrap !== undefined) writeFileSync(join(root, "package", "npm-shrinkwrap.json"), shrinkwrap);
    const tar = spawnSync("tar", ["-czf", "demo.tgz", "package"], { cwd: root, encoding: "utf8" });
    assert.equal(tar.status, 0, tar.stderr);
    const { status, stdout, stderr } = spawnSync(process.execPath, ["scripts/shrinkwrap.mjs", "--check", "demo.tgz"], { cwd: root, encoding: "utf8" });
    return { status, output: stdout + stderr };
  };
  const derived = sw.deriveShrinkwrap(root);
  const withEntry = (path: string, entry: Json) => {
    const shrinkwrap = JSON.parse(derived) as { packages: Json };
    shrinkwrap.packages[path] = entry;
    return JSON.stringify(shrinkwrap, null, 2) + "\n";
  };

  for (const [shrinkwrap, status, output] of [
    [undefined, 1, /does not contain npm-shrinkwrap\.json/],
    [derived, 0, /shrinkwrap ok: 5 locked packages/],
    [withEntry("node_modules/typescript", { version: "5.9.3", dev: true }), 1, /no production dependency reaches: node_modules\/typescript/],
    [withEntry("node_modules/orphan", { version: "1.0.0", optional: true }), 1, /no production dependency reaches: node_modules\/orphan/],
    [withEntry("node_modules/shared", { version: "1.0.1" }), 1, /is stale/],
  ] as const) {
    const result = check(shrinkwrap);
    assert.match(result.output, output);
    assert.equal(result.status, status, result.output);
  }
});

test("shrinkwrap: a stale lock (dependency range or version) is refused", () => {
  const bumpedDep = plant({ ...PKG, dependencies: { zod: "^3.25.0" } }, lockFor(PKG));
  const bumpedVersion = plant({ ...PKG, version: "1.0.1" }, lockFor(PKG));
  assert.throws(() => sw.deriveShrinkwrap(bumpedDep), /stale.*dependencies differ/s);
  assert.throws(() => sw.deriveShrinkwrap(bumpedVersion), /stale.*version: package.json has 1.0.1/s);
});

test("shrinkwrap: this repo's lock derives one, without devDependencies", () => {
  const out = JSON.parse(sw.deriveShrinkwrap(REPO_ROOT)) as { packages: Record<string, Json> };
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    files: string[];
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.ok("@opencode/plugin" in pkg.devDependencies);
  for (const dev of Object.keys(pkg.devDependencies)) {
    assert.equal(out.packages[`node_modules/${dev}`], undefined, `${dev} must not be in the shrinkwrap`);
  }
  assert.ok(out.packages["node_modules/zod"], "runtime dependencies stay locked");
  assert.ok(pkg.files.includes("npm-shrinkwrap.json"), "npm 10/11 pack it only when listed in files");
  assert.equal(pkg.scripts.prepack, "node scripts/shrinkwrap.mjs");
  assert.equal(pkg.scripts.postpack, "node scripts/shrinkwrap.mjs --clean");
});
