/** A daemon whose thread is lowering-worker.ts. */
import { Daemon } from "../core/daemon.js";

const [, , , stateDir, , socket] = process.argv;
await new Daemon({ stateDir, socket, footprintWorker: new URL("./lowering-worker.js", import.meta.url) }).start();
