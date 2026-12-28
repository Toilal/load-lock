/** The footprints of the tracked jobs, as the daemon gets them from the thread that samples. */
import { Worker } from "node:worker_threads";
import type { Footprint, JobUse, Lowered } from "../shared/protocol.js";
import { type FollowedJob, monotonicEpochMs } from "./footprint.js";
import type { Followed, Sampled } from "./footprint-worker.js";

export interface FootprintsOptions {
  onFootprint: (requestId: string, footprint: Footprint, use?: JobUse) => void;
  onLowered: (requestId: string, lowered: Lowered) => void;
  onRefused: (requestId: string) => void;
  /** Called once for a failure that lasts. */
  onFailure: (failure: string) => void;
  worker?: URL;
}

export class Footprints {
  /** Why the last sample gave no figure; undefined once one did. */
  failure: string | undefined;
  private worker: Worker | undefined;
  private followed = "";
  /** By request, for the jobs that load-lock started, as long as they are followed. */
  private startedAt = new Map<string, number>();

  constructor(private readonly opts: FootprintsOptions) {}

  /** Samples `jobs`, and no other from now on; the command of `justStarted` has just been started. The thread starts with the first job. */
  follow({ jobs, lower }: Followed, justStarted?: string): void {
    const ids = [lower, ...jobs.map(({ requestId }) => requestId)].join();
    if (ids === this.followed) return;
    this.followed = ids;
    if (justStarted) this.startedAt.set(justStarted, monotonicEpochMs());
    for (const id of this.startedAt.keys()) if (!jobs.some(({ requestId }) => requestId === id)) this.startedAt.delete(id);
    if (jobs.length > 0) this.worker ??= this.start();
    this.worker?.postMessage({ jobs: jobs.map((job) => ({ ...job, startedAt: this.startedAt.get(job.requestId) })), lower } satisfies Followed);
  }

  stop(): void {
    void this.worker?.terminate();
    this.worker = undefined;
  }

  private start(): Worker | undefined {
    try {
      const worker = new Worker(this.opts.worker ?? new URL("./footprint-thread.js", import.meta.url));
      worker.unref();
      worker.on("message", ({ footprints, failure, lowered = [], refused = [] }: Sampled) => {
        for (const change of lowered) this.opts.onLowered(...change);
        refused.forEach(this.opts.onRefused);
        if (lowered.length || refused.length) return;
        this.failed(failure);
        for (const sampledJob of footprints) this.opts.onFootprint(...sampledJob);
      });
      // The jobs of now stay without a figure; the next ones get another thread.
      worker.on("error", (err) => {
        if (this.worker === worker) this.worker = undefined;
        this.failed(String((err as Error)?.message ?? err));
      });
      return worker;
    } catch (err) {
      this.failed((err as Error).message);
      return undefined;
    }
  }

  private failed(failure: string | undefined): void {
    if (failure && failure !== this.failure) this.opts.onFailure(failure);
    this.failure = failure;
  }
}
