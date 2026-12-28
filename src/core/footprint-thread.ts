/** The entry of the thread that follows the jobs of the daemon. Import footprint-worker.ts instead: it listens to nothing by itself. */
import { parentPort } from "node:worker_threads";
import { followJobs } from "./footprint-worker.js";
import { processReader } from "./process-readers.js";

parentPort!.on("message", followJobs(processReader(), (sampled) => parentPort!.postMessage(sampled)));
