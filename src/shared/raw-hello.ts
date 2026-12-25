import { connect } from "node:net";
import type { HelloResult, StatusResult } from "./protocol.js";

/** The daemon's identity, for `service stop`, post-restart confirmation and the daemon lock. */
export function rawHello(sockPath: string, timeoutMs = 2000): Promise<Partial<HelloResult> | null> {
  return rawRequest("hello", sockPath, timeoutMs);
}

/** What `status` answers. */
export function rawStatus(sockPath: string, timeoutMs = 2000): Promise<Partial<StatusResult> | null> {
  return rawRequest("status", sockPath, timeoutMs);
}

/**
 * One request over a raw socket connection: deliberately does NOT send
 * clientVersion, so asking a daemon never orders it to self-restart.
 * Best-effort: resolves null on any failure.
 */
function rawRequest(method: string, sockPath: string, timeoutMs: number): Promise<any> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const done = (v: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(v as any);
    };
    const sock = connect(sockPath, () => {
      sock.write(JSON.stringify({ id: 1, method, params: {} }) + "\n");
    });
    sock.setEncoding("utf8").on("data", (chunk) => {
      buf += chunk;
      const idx = buf.indexOf("\n");
      if (idx === -1) return;
      try {
        const msg = JSON.parse(buf.slice(0, idx));
        done(msg.ok ? msg.result : null);
      } catch {
        done(null);
      }
    });
    sock.on("error", () => done(null));
    sock.on("close", () => done(null));
    const timer = setTimeout(() => done(null), timeoutMs);
  });
}
