/** The wire types, the checks of the daemon and the adapter guide name the same methods and params (#36). */
import "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RPC_PARAMS } from "../shared/validate.js";

const read = (...path: string[]) => readFileSync(join(import.meta.dirname, "..", "..", ...path), "utf8");

test("every params interface of the protocol is that of a method", () => {
  const source = read("src", "shared", "protocol.ts");
  const declared = [...source.matchAll(/^export interface (\w+Params)\b/gm)].map((m) => m[1]);
  const methods = /^export interface RpcMethods \{$(.*?)^\}$/ms.exec(source)![1];
  const used = new Set([...methods.matchAll(/params: (\w+Params)\b/g)].map((m) => m[1]));
  assert.ok(declared.length > 10);
  assert.deepEqual(declared.filter((name) => !used.has(name)), []);
});

test("docs/ADAPTERS.md lists the params the daemon reads", () => {
  const rows = read("docs", "ADAPTERS.md").split("\n").filter((line) => /^\| `[a-z_]+[ `]/.test(line));
  const documented = rows
    .map((row) => row.split(" | ")[0])
    .flatMap((cell) => [...cell.matchAll(/`([a-z_]+) \{([^}]*)\}`/g)])
    .map(([, method, params]) => [method, params.split(", ").sort()] as const);
  assert.ok(documented.some(([method]) => method === "acquire"));
  for (const [method, params] of documented) {
    const { required = {}, optional = {} } = RPC_PARAMS[method as keyof typeof RPC_PARAMS] as Record<string, object>;
    assert.deepEqual(params, [...Object.keys(required), ...Object.keys(optional).map((name) => `${name}?`)].sort(), method);
  }
});
