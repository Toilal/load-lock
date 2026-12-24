import { connect } from "node:net";
import type { HelloResult } from "./protocol.js";

/**
 * Version-less hello over a raw socket connection: deliberately does NOT
 * send clientVersion, so asking a daemon for its identity never orders it
 * to self-restart (used by `service stop`, post-restart confirmation and the daemon lock).
 * Best-effort: resolves null on any failure.
 */
export function rawHello(sockPath: string, timeoutMs = 2000): Promise<Partial<HelloResult> | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const done = (v: unknown) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(v as any);
    };
    const sock = connect(sockPath, () => {
      sock.write(JSON.stringify({ id: 1, method: "hello", params: {} }) + "\n");
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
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
    const timer = setTimeout(() => done(null), timeoutMs);
    timer.unref?.();
  });
}
