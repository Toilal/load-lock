/**
 * The project a directory belongs to: its git repository, the same for all its
 * worktrees and clones, else the directory.
 *
 * The files of git are read, and `git` is never started: the configuration of a
 * directory that is not trusted can have it run commands. What is read only
 * names the project.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFile } from "./bounded-file.js";
import { gitRoot, realpathOr } from "./paths.js";

const MAX_CONFIG_BYTES = 1024 * 1024;
/** A longer line of it is no address of a remote. */
const MAX_CONFIG_LINE = 4 * 1024;
const MAX_POINTER_BYTES = 8 * 1024;
/** A clone of a clone of a clone on the same machine. */
const MAX_LOCAL_ORIGINS = 5;

export interface Project {
  /** The same for each checkout of the repository. Never holds the credentials of a remote. */
  key: string;
  name: string;
  /** The checkout that the directory is part of, or the directory; its links are resolved. */
  root: string;
}

export function projectOf(dir: string): Project {
  const real = realpathOr(resolve(dir));
  const root = gitRoot(real);
  if (root === null) return { key: `directory:${real}`, name: basename(real), root: real };
  return { ...repositoryAt(root, MAX_LOCAL_ORIGINS), root };
}

/** `dir` is the root of a checkout, or a bare repository. */
function repositoryAt(dir: string, localOrigins: number): Pick<Project, "key" | "name"> {
  const common = commonDir(dir);
  const home = basename(common) === ".git" ? dirname(common) : common;
  const url = originUrl(common);
  const remote = url === undefined ? undefined : remoteAt(url, home);
  if (remote && "path" in remote) {
    if (localOrigins > 0 && remote.path !== home && isRepository(remote.path)) return repositoryAt(remote.path, localOrigins - 1);
  } else if (remote) {
    return { key: `remote:${remote.address}`, name: basename(remote.address) };
  }
  return { key: `repository:${realpathOr(common)}`, name: withoutGit(basename(home)) };
}

const isRepository = (dir: string) => existsSync(join(dir, ".git")) || (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "config")));

/** The directory that the worktrees of a repository share, `dir` itself for a bare one. */
function commonDir(dir: string): string {
  const dotGit = join(dir, ".git");
  if (!existsSync(dotGit)) return dir;
  try {
    if (statSync(dotGit).isDirectory()) return realpathSync(dotGit);
    const target = /^gitdir: (.+)/.exec(read(dotGit, MAX_POINTER_BYTES))?.[1];
    if (target === undefined) return dotGit;
    const gitDir = resolve(dir, target.trimEnd());
    const shared = join(gitDir, "commondir");
    return existsSync(shared) ? resolve(gitDir, read(shared, MAX_POINTER_BYTES).trimEnd()) : gitDir;
  } catch {
    return dotGit;
  }
}

const read = (path: string, maxBytes: number) => readRegularFile(realpathSync(path), maxBytes);

/** The url of `origin`, else that of the only remote. */
function originUrl(common: string): string | undefined {
  let config: string;
  try {
    config = read(join(common, "config"), MAX_CONFIG_BYTES);
  } catch {
    return undefined;
  }
  const urls = new Map<string, string>();
  let remote: string | undefined;
  for (const line of config.split("\n")) {
    if (line.length > MAX_CONFIG_LINE) continue;
    const section = /^\s*\[\s*([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (section) remote = section[1].toLowerCase() === "remote" ? section[2] : undefined;
    if (remote === undefined || urls.has(remote)) continue;
    const [name, ...value] = line.slice(section?.[0].length ?? 0).split("=");
    if (name.trim().toLowerCase() === "url") urls.set(remote, configValue(value.join("=")));
  }
  return urls.get("origin") ?? (urls.size === 1 ? [...urls.values()][0] : undefined);
}

/** A value of a git configuration, without its quotes nor the comment behind it. */
function configValue(written: string): string {
  const value = written.trim();
  if (value.startsWith('"')) return value.slice(1).split('"')[0];
  const comment = value.search(/[#;]/);
  return (comment === -1 ? value : value.slice(0, comment)).trimEnd();
}

/** `host/path` for a remote, whatever the protocol, the user or the port, or the path of a repository of this machine. */
function remoteAt(url: string, home: string): { address: string } | { path: string } | undefined {
  if (!url) return undefined;
  if (url.includes("://")) {
    try {
      const { protocol, hostname, pathname } = new URL(url);
      return protocol === "file:" ? { path: realpathOr(fileURLToPath(url)) } : addressOf(hostname, pathname);
    } catch {
      return undefined;
    }
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\\\s]{2,}):(.+)$/.exec(url);
  return scp ? addressOf(scp[1], scp[2]) : { path: realpathOr(resolve(home, url)) };
}

function addressOf(host: string, path: string): { address: string } | undefined {
  const repository = withoutGit(path.split("/").filter(Boolean).join("/"));
  return repository ? { address: `${host}/${repository}`.toLowerCase() } : undefined;
}

const withoutGit = (name: string) => name.replace(/\.git$/, "");
