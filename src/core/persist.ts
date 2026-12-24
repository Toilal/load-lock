/**
 * Atomic JSON persistence for daemon config + change history.
 * State dir: $XDG_STATE_HOME/load-lock (default ~/.local/state/load-lock;
 * Windows: %LOCALAPPDATA%\load-lock — see shared/transport.ts).
 *
 * Configuration persists across daemon restarts, plus the journal
 * (journal.json): held permits AND queued/offered requests. Held permits
 * are restored conservatively (tracked jobs re-checked for liveness, same
 * permit tokens so late releases stay idempotent); queued requests are
 * re-queued FIFO with the same requestIds (see docs/ARCHITECTURE.md).
 */
import { copyFileSync, mkdirSync, writeFileSync, renameSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { MachineConfig, ConfigHistoryEntry, JournalEntry } from "../shared/protocol.js";
import { defaultConfig } from "./state.js";
import { resolveStateDir, resolveSocketPath } from "../shared/transport.js";
import { checkStoredConfig, isJsonObject } from "../shared/validate.js";

export function stateDir(override?: string): string {
  return resolveStateDir(process.platform, process.env, override);
}

export function socketPath(override?: string): string {
  return resolveSocketPath(process.platform, process.env, override);
}

// --------------------------------------------------------------------------
// Format version + compatibility (issue #51). Several runtime copies may share
// one state dir, so an OLDER daemon can load files written by a NEWER one
// (downgrade) and vice versa. The promise (docs/ARCHITECTURE.md):
//  - format changes are additive; readers ignore what they don't understand;
//  - unknown fields survive a rewrite (config.json: top level, inside
//    `config`, inside pools; journal: per entry while the entry is live);
//  - unknown journal entry kinds are skipped (reported), never fatal;
//  - an incompatible change would use a NEW file name, never reinterpret
//    these files.
// Files written before versioning carry no formatVersion (=> 0).

/** Format version this code writes into config.json and journal entries. */
export const STATE_FORMAT_VERSION = 1;

const KNOWN_STATE_KEYS = new Set(["formatVersion", "config", "history"]);

/** What reading a state file gave: a damaged one still yields a usable value. */
export interface StoredConfig {
  config: MachineConfig;
  history: ConfigHistoryEntry[];
  formatVersion: number;
  problems: string[];
  /** The whole file was unusable and set aside. */
  damaged: boolean;
}

export interface StoredJournal {
  /** Entries as stored: `Machine.restore` checks each of them. */
  entries: unknown[];
  problems: string[];
}

/** The parsed file; undefined when there is none. Throws when it is damaged. */
function readJson(path: string): unknown {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${path} cannot be read (${(err as NodeJS.ErrnoException).code})`);
  }
  try {
    return JSON.parse(content);
  } catch {
    // The parser's message quotes the file, which may hold permit tokens.
    throw new Error(`${path} is not valid JSON`);
  }
}

function readConfig(dir: string): StoredConfig {
  const path = join(dir, "config.json");
  const raw = readJson(path);
  if (raw === undefined) return { config: defaultConfig(), history: [], formatVersion: STATE_FORMAT_VERSION, problems: [], damaged: false };
  if (!isJsonObject(raw) || !isJsonObject(raw.config)) throw new Error(`${path} holds no configuration`);
  // Unknown fields inside `config` ride along in memory and are written back by saveState.
  const { config, problems } = checkStoredConfig(raw.config, defaultConfig());
  const stored = raw.history ?? [];
  const history = Array.isArray(stored) ? stored.filter(isJsonObject) : [];
  if (!Array.isArray(stored) || history.length < stored.length) problems.push("history has malformed entries; they are left out");
  return {
    config,
    history: history as unknown as ConfigHistoryEntry[],
    formatVersion: typeof raw.formatVersion === "number" ? raw.formatVersion : 0,
    problems: problems.map((problem) => `${path}: ${problem}`),
    damaged: false,
  };
}

function readJournal(dir: string): unknown[] {
  const path = journalPath(dir);
  const raw = readJson(path);
  if (raw === undefined) return [];
  if (Array.isArray(raw)) return raw;
  if (isJsonObject(raw) && Array.isArray(raw.entries)) return raw.entries;
  throw new Error(`${path} holds no journal`);
}

/** Keeps the latest damaged file as `<path>.corrupt`, out of the way of the next write. */
function setAside(path: string): string {
  const aside = `${path}.corrupt`;
  try {
    renameSync(path, aside);
    return `kept as ${aside}`;
  } catch (err) {
    return `it could not be kept as ${aside} (${(err as NodeJS.ErrnoException).code})`;
  }
}

/** Never throws: a damaged config.json is set aside, a bad value in it gives way to its default. */
export function loadState(dir: string): StoredConfig {
  try {
    return readConfig(dir);
  } catch (err) {
    const problem = `${(err as Error).message}; ${setAside(join(dir, "config.json"))}, started with the default configuration`;
    return { config: defaultConfig(), history: [], formatVersion: STATE_FORMAT_VERSION, problems: [problem], damaged: true };
  }
}

/** What is wrong with the state files as they are on disk; changes nothing. */
export function stateFileProblems(dir: string): string[] {
  const problems: string[] = [];
  try {
    problems.push(...readConfig(dir).problems);
  } catch (err) {
    problems.push(`${(err as Error).message}; the daemon sets it aside and uses the default configuration when it starts`);
  }
  try {
    readJournal(dir);
  } catch (err) {
    problems.push(`${(err as Error).message}; the daemon sets it aside and starts without its permits and requests`);
  }
  return problems;
}

export function saveState(dir: string, config: MachineConfig, history: ConfigHistoryEntry[]): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.json");
  // Preserve top-level fields written by a newer format (never rewrite
  // destructively). Best-effort: an unreadable file has nothing to keep.
  const extra: Record<string, unknown> = {};
  try {
    const prev = JSON.parse(readFileSync(path, "utf8"));
    if (isJsonObject(prev)) for (const [k, v] of Object.entries(prev)) if (!KNOWN_STATE_KEYS.has(k)) extra[k] = v;
  } catch {
    /* missing or corrupt: nothing to preserve */
  }
  replaceFile(path, { formatVersion: STATE_FORMAT_VERSION, ...extra, config, history });
}

/** Atomic on POSIX: readers never see a partial file. */
function replaceFile(path: string, content: unknown): void {
  const tmp = join(dirname(path), `.${basename(path)}.tmp-${process.pid}`);
  try {
    writeFileSync(tmp, JSON.stringify(content, null, 2) + "\n", { mode: 0o644 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* the write error is the one to report */
    }
    throw err;
  }
}

// --------------------------------------------------------------------------
// Journal: held permits AND queued/offered requests, persisted so a daemon
// restart can conservatively reconcile running ownership (tracked jobs keep
// their permit; confirmed-dead jobs release) and re-queue waiters FIFO with
// the same requestIds (offered entries come back as queued; issue #34).

export function journalPath(dir: string): string {
  return join(dir, "journal.json");
}

// The journal stays a bare JSON array (what every released daemon reads); the
// format version is stamped per entry. An object form `{ entries: [...] }` is
// accepted too, so a future format may wrap the array without breaking us.
/** Never throws: a damaged journal.json is set aside. */
export function loadJournal(dir: string): StoredJournal {
  try {
    return { entries: readJournal(dir), problems: [] };
  } catch (err) {
    const problem = `${(err as Error).message}; ${setAside(journalPath(dir))}, started without its permits and requests`;
    return { entries: [], problems: [problem] };
  }
}

/** Keeps journal.json as it is before entries that cannot be restored are written out of it. */
export function copyJournalAside(dir: string): string {
  const aside = `${journalPath(dir)}.corrupt`;
  try {
    copyFileSync(journalPath(dir), aside);
    return `the file as it was is kept as ${aside}`;
  } catch (err) {
    return `the file could not be kept as ${aside} (${(err as NodeJS.ErrnoException).code})`;
  }
}

export function saveJournal(dir: string, entries: JournalEntry[]): void {
  replaceFile(journalPath(dir), entries.map((e) => ({ formatVersion: STATE_FORMAT_VERSION, ...e })));
}
