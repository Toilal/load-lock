/**
 * Package-version plumbing for the update story (issue #34).
 *
 * Every load-lock process — daemon, CLI, MCP server, plugin — learns its
 * own on-disk package version by reading the package.json that ships next
 * to its compiled dist/ tree. That version takes part in the client→daemon
 * handshake: clients stamp every request envelope with it
 * (`clientVersion`), the daemon stamps every hello with it
 * (`daemonVersion`), and a strictly-newer client makes the daemon look
 * for code that new to restart onto (see core/daemon.ts).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DAEMON_PROTOCOL_VERSION } from "./protocol.js";

let cached: string | undefined;

/**
 * What to tell a user whose daemon is older than the running copy.
 * `sandbox`: the daemon answered on its sandbox socket, where it ignores
 * the client's version.
 */
export function skewHint(sandbox?: boolean): string {
  return sandbox
    ? "a sandboxed client cannot restart it: run `load-lock service restart` on the host"
    : "it restarts by itself only onto its own updated copy or the PATH install, when one is new enough; " +
        "otherwise run `load-lock service restart` from the newer copy";
}

/**
 * Package root of THIS copy (the directory holding its package.json):
 * dist/shared/version.js → <package root>. Sent in the request envelope as
 * `clientRoot` and recorded by the daemon (issue #52).
 */
export function packageRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/** Version of THIS copy of load-lock (the on-disk install running now). */
export function packageVersion(): string {
  if (cached === undefined) {
    try {
      // dist/shared/version.js → <package root>/package.json — resolves the
      // same way in the repo checkout, a global CLI install, and an
      // opencode cache copy. npm always ships package.json with the tarball.
      const pkgPath = join(packageRoot(), "package.json");
      cached = String(JSON.parse(readFileSync(pkgPath, "utf8")).version ?? "0.0.0");
    } catch {
      cached = "0.0.0";
    }
  }
  return cached;
}

/**
 * Best-effort dotted-version comparison ("1.2.1" vs "1.10.0"): numeric
 * segments compared left to right, missing segments as 0, non-numeric
 * prefixes of a segment ("2-beta" → 2) tolerated. Returns -1 / 0 / 1.
 * Unparseable input never throws — it compares as 0.0.0, so the daemon
 * never acts (restarts) on a garbage version.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function parse(v: string): number[] {
  return v
    .split(".")
    .map((seg) => {
      const m = /^(\d+)/.exec(seg.trim());
      return m ? Number(m[1]) : 0;
    });
}

/** What to say when the daemon speaks another protocol version than this copy. Nothing is refused: see DAEMON_PROTOCOL_VERSION. */
export function protocolNote(daemonProtocol: unknown): string | undefined {
  if (daemonProtocol === DAEMON_PROTOCOL_VERSION) return undefined;
  const theirs = typeof daemonProtocol === "number" ? `v${daemonProtocol}` : "of an unknown version";
  return `the daemon speaks protocol ${theirs}, this CLI v${DAEMON_PROTOCOL_VERSION}: if a command misbehaves, update the older of the two`;
}
