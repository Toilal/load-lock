/** The thread of a test daemon: a shortage while the file named by LL_TEST_SHORT exists, a clock 20 times faster, and a systemd that refuses. */
import { existsSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import type { CpuReader } from "../core/cpu-shortage.js";
import { followJobs } from "../core/footprint-worker.js";
import { LowPriority, OwnScope } from "../core/lowering-ways.js";
import { processReader } from "../core/process-readers.js";

const cpu: CpuReader = {
  read: () => (existsSync(process.env.LL_TEST_SHORT!) ? { state: "short", busyCores: 0.5, cores: 1 } : { state: "enough", busyCores: 0, cores: 1 }),
  reset: () => {},
};
const systemd = new OwnScope({ busctl: () => Promise.reject(new Error("refused")) });
const ways = process.platform === "linux" ? [systemd, new LowPriority()] : [new LowPriority()];
// Without a bound on what the samples cost, their pace does not depend on the load of the machine.
const reader = Object.assign(processReader(), { share: 1 });
const follow = followJobs(reader, (sampled) => parentPort!.postMessage(sampled), { cpu, ways, now: () => performance.now() * 20 });
// Imported in a thread, footprint-worker.js listens too, with the CPU and the systemd of this machine.
parentPort!.removeAllListeners("message");
parentPort!.on("message", follow);
