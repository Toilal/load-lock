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
import { enclosingPackage, type PkgRootInfo } from "./pkginfo.js";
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

/** THIS copy, by its package.json; null when it cannot be read. */
export function ownPackage(): PkgRootInfo | null {
  return enclosingPackage(packageRoot());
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
 * Semver precedence: numbers left to right, a prerelease below its release,
 * build metadata ignored. Lenient: a missing segment is 0, and so is one that
 * does not start with a digit, so that garbage never throws nor passes for a
 * newer version. The launcher and the Hermes plugin hold a copy, compared by
 * src/test/parity-cases.json. Returns -1 / 0 / 1.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.numbers.length, pb.numbers.length); i++) {
    const x = pa.numbers[i] ?? 0;
    const y = pb.numbers[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return comparePrereleases(pa.prerelease, pb.prerelease);
}

/** The order of two prereleases, as their dot-separated identifiers; none is a release. */
function comparePrereleases(a: string[], b: string[]): number {
  if (!a.length || !b.length) return Math.sign(b.length - a.length);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const numeric = [x, y].map((id) => /^\d+$/.test(id));
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
    const [p, q] = numeric[0] ? [Number(x), Number(y)] : [x, y];
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

function parse(v: string): { numbers: number[]; prerelease: string[] } {
  const [, core, prerelease] = /^([^-+]*)(?:-([^+]*))?/.exec(v)!;
  return {
    numbers: core.split(".").map((segment) => Number(/^\s*(\d+)/.exec(segment)?.[1] ?? 0)),
    prerelease: prerelease ? prerelease.split(".") : [],
  };
}

/** What to say when the daemon speaks another protocol version than this copy. Nothing is refused: see DAEMON_PROTOCOL_VERSION. */
export function protocolNote(daemonProtocol: unknown): string | undefined {
  if (daemonProtocol === DAEMON_PROTOCOL_VERSION) return undefined;
  const theirs = typeof daemonProtocol === "number" ? `v${daemonProtocol}` : "of an unknown version";
  return `the daemon speaks protocol ${theirs}, this CLI v${DAEMON_PROTOCOL_VERSION}: if a command misbehaves, update the older of the two`;
}
