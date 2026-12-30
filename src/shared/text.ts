/**
 * Free text given by agents: what the daemon stores of it, and what goes to a
 * terminal. Cleaned, never refused, so that no caller fails over its wording.
 */
import { createHash } from "node:crypto";
import type { JobIdentity, Recognised } from "./protocol.js";

const CONTROL = /[\x00-\x1f\x7f-\x9f]/g;

export const MAX_REASON = 500;
export const MAX_OUTCOME = 100;
export const MAX_LABEL = 100;
/** `prefix:label`, as a request with a label prefix stores it. */
export const MAX_PREFIXED_LABEL = 2 * MAX_LABEL + 1;
export const MAX_OP_KEY = 200;
export const MAX_CWD = 4096;

const MAX_JOB_ID = 64;
const MAX_JOB_NAME = 200;
const MAX_JOB_IGNORED = 20;

const KEY_HASH_LENGTH = 16;

/** On one line, without control characters. */
export const printable = (value: string): string => value.replace(CONTROL, " ");

/** The same for a text of several lines, which it keeps. */
export const printableLines = (value: string): string => value.split("\n").map(printable).join("\n");

/** JSON for a terminal: `JSON.stringify` leaves DEL and the C1 controls as they are. */
export const printableJson = (value: unknown, indent?: number): string =>
  JSON.stringify(value, null, indent).replace(/[\x7f-\x9f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** The first `max` UTF-16 units, without half of a surrogate pair at the end. */
const cut = (value: string, max: number): string => value.slice(0, max).replace(/[\ud800-\udbff]$/, "");

export const boundedText = (value: string, max: number): string => {
  const clean = printable(value);
  return clean.length > max ? cut(clean, max) : clean;
};

/**
 * An op key as stored. One that is cut or cleaned ends with a hash of the
 * whole, so that two keys stay distinct. Stable: a stored key gives itself.
 * `clean` is the key without the characters it must not hold.
 */
export function boundedOpKey(opKey: string, clean = printable(opKey)): string {
  if (clean === opKey && opKey.length <= MAX_OP_KEY) return opKey;
  const hash = createHash("sha256").update(opKey).digest("hex").slice(0, KEY_HASH_LENGTH);
  return `${cut(clean, MAX_OP_KEY - KEY_HASH_LENGTH - 1)}#${hash}`;
}

/** A job as the daemon stores it: the fields it knows, bounded. */
export function boundedJob({ rules, project, directory, job, variant, family, tool, ignored }: JobIdentity): JobIdentity {
  const recognised = ({ id, name }: Recognised) => ({ id: boundedText(id, MAX_JOB_ID), name: boundedText(name, MAX_JOB_NAME) });
  return {
    ...(rules === undefined ? {} : { rules }),
    project: recognised(project),
    ...(directory === undefined ? {} : { directory: boundedText(directory, MAX_CWD) }),
    job: recognised(job),
    ...(variant === undefined ? {} : { variant: boundedText(variant, MAX_JOB_ID) }),
    family: recognised(family),
    tool: recognised(tool),
    ignored: ignored.slice(0, MAX_JOB_IGNORED).map((text) => boundedText(text, MAX_JOB_NAME)),
  };
}

/** The free text of a request, as the daemon stores it. */
export function boundedRequestText<T extends { opKey: string; reason: string; agentLabel?: string; cwd?: string; job?: JobIdentity }>(request: T, maxLabel = MAX_LABEL): T {
  const { opKey, reason, agentLabel, cwd, job } = request;
  return {
    ...request,
    opKey: boundedOpKey(opKey),
    reason: boundedText(reason, MAX_REASON),
    ...(agentLabel === undefined ? {} : { agentLabel: boundedText(agentLabel, maxLabel) }),
    ...(cwd === undefined ? {} : { cwd: boundedText(cwd, MAX_CWD) }),
    ...(job === undefined ? {} : { job: boundedJob(job) }),
  };
}

/** Compact human duration: "412ms", "3s", "4m 12s", "2h 05m", "3d 4h". */
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "–";
  const neg = ms < 0;
  let s = Math.floor(Math.abs(ms) / 1000);
  let out: string;
  if (s < 1) out = `${Math.max(0, Math.round(Math.abs(ms)))}ms`;
  else if (s < 60) out = `${s}s`;
  else if (s < 3600) out = `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  else if (s < 86400) out = `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  else out = `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
  return neg ? `-${out}` : out;
}

/** Of an estimate, no more precise than it is: "20s", "6m", "1h 05m". */
export function roughDuration(ms: number): string {
  const seconds = Math.max(10, Math.round(ms / 10_000) * 10);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(ms / 60_000) || 1;
  return minutes < 60 ? `${minutes}m` : fmtDuration(Math.round(minutes / 5) * 5 * 60_000);
}

/** Byte counts: "12.4Gi", "512Mi", "3.4Ki". */
export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "–";
  const units = ["B", "Ki", "Mi", "Gi", "Ti"];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 100 || u === 0 ? Math.round(v) : v.toFixed(1)}${units[u]}`;
}

/** "45s, 3.2 cores, 1.1Gi": what is known of them. */
export const needsText = ({ durationMs, cores, memoryBytes }: { durationMs?: number; cores?: number; memoryBytes?: number }): string =>
  [durationMs !== undefined && fmtDuration(durationMs), cores !== undefined && `${cores.toFixed(1)} cores`, memoryBytes !== undefined && fmtBytes(memoryBytes)].filter(Boolean).join(", ");
