/** What the published package holds and exports, and what the layers of the source may import. */
import { tempDir, testEnv } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const read = (...file: string[]) => readFileSync(join(REPO_ROOT, ...file), "utf8");
const pkg = JSON.parse(read("package.json")) as { name: string; exports: Record<string, { types: string; default: string }> };

test("the entry points ARCHITECTURE.md lists as frozen are those exported, and are packed", (t) => {
  const section = /^## Package entry points\n([^]*?)^## /m.exec(read("docs", "ARCHITECTURE.md"))![1];
  const rows = section.split("\n").filter((line) => line.startsWith("| `"));
  const frozen = rows.flatMap((row) => [...row.split("|")[1].matchAll(/`([^`]+)`/g)].map(([, specifier]) => specifier));
  assert.deepEqual(Object.keys(pkg.exports).map((key) => pkg.name + key.slice(1)).sort(), [...frozen].sort());

  const pack = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: REPO_ROOT,
    env: testEnv({ npm_config_cache: tempDir("ll-pack-", t) }),
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  assert.equal(pack.status, 0, pack.stderr);
  const packed = (JSON.parse(pack.stdout) as [{ files: { path: string }[] }])[0].files.map((file) => file.path);
  assert.deepEqual(packed.filter((path) => path.startsWith("dist/test")), []);
  for (const specifier of frozen) {
    const entry = pkg.exports[`.${specifier.slice(pkg.name.length)}`];
    assert.equal(import.meta.resolve(specifier), new URL(entry.default, `file://${REPO_ROOT}/`).href);
    for (const file of [entry.default, entry.types]) assert.ok(packed.includes(file.slice(2)), `${specifier}: ${file} is not packed`);
  }
  assert.throws(() => import.meta.resolve(`${pkg.name}/dist/core/persist.js`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
});

test("src/shared/ imports nothing from the layers above it", () => {
  const above = readdirSync(join(REPO_ROOT, "src", "shared"))
    .filter((file) => /"\.\.\/(core|cli|mcp|tools|adapters|dashboard)\//.test(read("src", "shared", file)));
  assert.deepEqual(above, []);
});
