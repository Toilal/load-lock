/** What load-lock needs once installed, against what package.json and the lock give its users (#28). */
import { tempDir } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const readJson = (file: string) => JSON.parse(readFileSync(join(REPO_ROOT, file), "utf8"));
const pkg = readJson("package.json") as {
  engines: { node: string };
  exports: Record<string, { default: string }>;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
};

test("the OpenCode entries load with only the declared dependencies and peers installed", async (t) => {
  const root = tempDir("ll-runtime-deps-", t);
  cpSync(join(REPO_ROOT, "package.json"), join(root, "package.json"));
  cpSync(join(REPO_ROOT, "dist"), join(root, "dist"), { recursive: true, filter: (src) => src !== join(REPO_ROOT, "dist", "test") });
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })) {
    const link = join(root, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(REPO_ROOT, "node_modules", name), link, "junction");
  }
  assert.ok(!existsSync(join(root, "node_modules", "@opencode")));

  for (const [entry, id] of [[".", "load-lock"], ["./tui", "load-lock.tui"]]) {
    const { default: plugin } = await import(pathToFileURL(join(root, pkg.exports[entry].default)).href);
    assert.equal(plugin.id, id);
    assert.equal(typeof plugin.setup, "function");
    assert.deepEqual(Object.keys(plugin).sort(), ["id", "setup"]);
  }
});

/** Whether `range` takes `floor` (x.0.0); a syntax this does not know counts as a refusal. */
function admits(range: string, floor: number): boolean {
  return range.split("||").some((part) => {
    const [, op, major, rest = ""] = /^\s*(>=|\^|)\s*v?(\d+)((?:\.(?:\d+|x))*)\s*$/.exec(part) ?? [];
    if (major === undefined) return false;
    return Number(major) === floor ? /^(\.(0|x))*$/.test(rest) : op === ">=" && Number(major) < floor;
  });
}

test("every locked production package accepts the lowest Node version of engines", () => {
  const floor = Number(/^>=(\d+)$/.exec(pkg.engines.node)?.[1]);
  assert.ok(floor > 0, `engines.node is not a plain floor: ${pkg.engines.node}`);
  assert.deepEqual([">= 0.6", ">=20", "18 || 20", "^20.0.0 || >=22", ">=22.12.0", "^20.17.0 || >=22.9.0"].map((r) => admits(r, 20)), [true, true, true, true, false, false]);

  const { packages } = readJson("package-lock.json") as { packages: Record<string, { dev?: boolean; devOptional?: boolean; optional?: boolean; engines?: { node?: string } }> };
  const refused = Object.entries(packages)
    .filter(([, e]) => !e.dev && !e.devOptional && !e.optional && e.engines?.node && !admits(e.engines.node, floor))
    .map(([path, e]) => `${path}: ${e.engines!.node}`);
  assert.deepEqual(refused, []);
});
