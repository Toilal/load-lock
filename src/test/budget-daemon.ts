/** A daemon on a planted machine of 16 cores and 32 GiB, described by the directory LL_TEST_MACHINE: see plantMachine() in budget.test.ts. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { Daemon } from "../core/daemon.js";
import { MachineWatch } from "../core/machine-watch.js";

const [, , , stateDir, , socket] = process.argv;
const dir = process.env.LL_TEST_MACHINE!;
const GIB = 1024 ** 3;
const machineWatch = new MachineWatch({
  cpu: { read: () => ({ state: existsSync(join(dir, "cpu-short")) ? "short" : "enough", busyCores: 0, cores: 16 }), reset: () => {} },
  pressure: dir,
  machine: {
    root: join(dir, "no-cgroup"),
    procCgroup: join(dir, "no-cgroup"),
    platform: "linux",
    os: { cpus: () => Array(16).fill(os.cpus()[0]), availableParallelism: () => 16, loadavg: () => [0, 0, 0], totalmem: () => 32 * GIB, freemem: () => Number(readFileSync(join(dir, "available-gib"), "utf8")) * GIB },
  },
});
const footprintWorker = process.env.LL_TEST_WORKER ? new URL(process.env.LL_TEST_WORKER) : undefined;
await new Daemon({ stateDir, socket, machineWatch, footprintWorker }).start();
