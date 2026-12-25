/** What is in the configs of a harness, read-only. */
import { ConfigFileError, UneditableConfigError, readConfigText, readJsonConfig } from "../md-section.js";
import { readText, sameFile } from "./entries.js";
import type { Ctx, HarnessDescriptor, Integration } from "./types.js";

export interface UnreadableConfig {
  file: string;
  /** What is wrong with it, e.g. the JSON parse error. */
  reason: string;
  /** Our entries may be in it: its text names load-lock, or cannot be read at all. */
  mentionsLoadLock: boolean;
  /** The harness can use it, and so can `scan`: only install does not edit it. */
  usable: boolean;
}

/** Every load-lock entry of a harness. Run from the home directory, a file of the user is the project's too: it counts once, as the user's. */
export function integrationsOf(d: HarnessDescriptor, c: Ctx): Integration[] {
  const all = [...d.parts(c).flatMap((p) => p.scan()), ...(d.scanElsewhere?.(c) ?? [])];
  const users = all.filter((i) => i.scope === "user");
  return all.filter((i) => i.scope === "user" || !users.some((u) => u.kind === i.kind && u.detail === i.detail && sameFile(u.file, i.file)));
}

/** The package roots that the entries of these harnesses run, those that are gone left out. */
export function copiesRunBy(all: HarnessDescriptor[], c: Ctx): string[] {
  const entries = all.flatMap((d) => integrationsOf(d, c));
  return [...new Set(entries.flatMap((i) => (i.copy && !i.stale ? [i.copy] : [])))];
}

/** The config files `load-lock install --harness <h>` merges into. */
export function configsOf(d: HarnessDescriptor, c: Ctx): string[] {
  return d.parts(c).flatMap((p) => p.configs);
}

/** Those `install` would refuse to rewrite. */
export function unreadableConfigs(d: HarnessDescriptor, c: Ctx): UnreadableConfig[] {
  const mentions = d.mentions ?? ((text: string) => /load-lock|LOAD_LOCK_/.test(text));
  const out: UnreadableConfig[] = [];
  for (const part of d.parts(c)) {
    for (const file of part.configs) {
      try {
        if (/\.(toml|yaml)$/.test(file)) readConfigText(file);
        else readJsonConfig(file);
        part.checkConfigs?.();
      } catch (e) {
        if (!(e instanceof ConfigFileError)) throw e;
        const text = readText(file);
        out.push({ file, reason: e.reason, mentionsLoadLock: text === undefined || mentions(text), usable: e instanceof UneditableConfigError });
      }
    }
  }
  return out;
}
