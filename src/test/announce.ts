/**
 * Preloaded in a load-lock command (NODE_OPTIONS=--import): keeps a file `<call>.<pid>`
 * in ANNOUNCE_DIR for each kind of daemon call answered to it, one byte a call, until it exits.
 * A key taken for the life of a connection is the call `hold`.
 */
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { LLClient } from "../shared/client.js";

const announced = new Set<string>();
process.once("exit", () => announced.forEach((file) => rmSync(file, { force: true })));

function announce(call: string): void {
  const file = join(process.env.ANNOUNCE_DIR!, `${call}.${process.pid}`);
  announced.add(file);
  appendFileSync(file, ".");
}

const { request } = LLClient.prototype;
LLClient.prototype.request = async function (this: LLClient, method, params = {}, opts) {
  const result: any = await request.call(this, method, params, opts);
  const call = params.hold ? "hold" : method;
  if (result?.first !== false) announce(call);
  return result;
};
