/** What the GitHub workflows must keep: pinned actions, a read-only token, tests before publishing (#29). */
import "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".github", "workflows");
const workflows = new Map(
  readdirSync(DIR).map((file) => {
    const lines = readFileSync(join(DIR, file), "utf8").split(/\r?\n/);
    return [file, lines.filter((line) => !/^\s*#/.test(line)).join("\n")];
  }),
);

/** The text of each job, by name. */
function jobs(file: string): Record<string, string> {
  const parts = workflows.get(file)!.split(/^jobs:\n/m)[1].split(/^ {2}([\w-]+):\n/m).slice(1);
  return Object.fromEntries(parts.flatMap((name, i) => (i % 2 === 0 ? [[name, parts[i + 1]]] : [])));
}

test("every action is pinned by commit, with its release in a comment", () => {
  for (const [file, text] of workflows) {
    const uses = text.split("\n").filter((line) => /\buses:/.test(line));
    assert.ok(uses.length > 0, file);
    for (const line of uses) assert.match(line, /uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, file);
  }
});

test("workflows read the repository, and only the publish job gets an OIDC token", () => {
  for (const [file, text] of workflows) {
    assert.match(text, /^permissions:\n {2}contents: read\n\n/m, file);
    const writers = Object.entries(jobs(file)).filter(([, job]) => /: write(-all)?\b/.test(job));
    assert.deepEqual(writers.map(([name]) => name), file === "publish.yml" ? ["publish"] : [], file);
  }
  assert.deepEqual(jobs("publish.yml").publish.match(/.*: write.*/g)?.map((line) => line.replace(/\s+#.*/, "")), ["      id-token: write"]);
});

test("the publish job publishes the tarball that the verify job tested and checked, and builds nothing", () => {
  const { verify, publish } = jobs("publish.yml");
  const steps = ["test \"$TAG\" = \"v$(node -p 'require(\"./package.json\").version')\"", "TAG: ${{ github.event.release.tag_name }}", "npm ci --ignore-scripts", "npm audit --omit=dev --audit-level=high", "npm test", "python3 -m unittest discover -s src/test/hermes", "npm pack", "node scripts/shrinkwrap.mjs --check ./*.tgz", "actions/upload-artifact@"];
  const positions = steps.map((step) => verify.indexOf(step));
  assert.ok(positions.every((at, i) => at > (positions[i - 1] ?? 0)), `${steps.join(", ")}: ${positions.join(", ")}`);
  assert.doesNotMatch(verify + publish, /continue-on-error|\bif:/);

  assert.match(publish, /^ {4}needs: verify$/m);
  assert.match(publish, /actions\/download-artifact@/);
  assert.deepEqual(publish.match(/run: .*/g), ["run: npm publish ./*.tgz --access public"]);
});

test("the production dependencies of the lockfile and of the published version are audited every week", () => {
  const text = workflows.get("audit.yml")!;
  assert.match(text, /^ {2}schedule:\n {4}- cron: "\d+ \d+ \* \* [0-6]"$/m);
  const { lockfile, published } = jobs("audit.yml");
  for (const job of [lockfile, published]) assert.match(job, /run: npm audit --omit=dev --audit-level=info$/m);
  assert.match(lockfile, /actions\/checkout@/);
  assert.match(published, /npm pack @aron98\/load-lock@latest\n[^]*--audit-level=info\n {8}working-directory: package$/m);
});
