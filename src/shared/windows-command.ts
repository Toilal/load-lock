/**
 * How to start a command on Windows, where Node finds only `.exe` and `.com`
 * files by their bare name, and refuses to start batch files such as `npm.cmd`
 * without a shell.
 */
import { closeSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { win32 } from "node:path";

export interface WindowsCommand {
  file: string;
  args: string[];
  /** The arguments are already quoted. */
  windowsVerbatimArguments?: boolean;
  /** A program with windows and no console. */
  graphical?: boolean;
}

const EXTENSIONS = [".com", ".exe", ".bat", ".cmd"];
const BATCH = /\.(bat|cmd)$/i;
/** What neither cmd.exe nor the C runtime gives a meaning to. */
const PLAIN = /^[\w#$*+\-./:?@\\]*[\w#$*+\-./:?@]$/;

/** `argv` as Node can start it. A command that is not found is left as it is, for Node to say so. */
export function windowsCommand(argv: string[], cwd = process.cwd(), env = process.env): WindowsCommand {
  const [name, ...args] = argv;
  const file = findCommand(name, cwd, env.PATH ?? "") ?? name;
  if (!BATCH.test(file)) return { file, args, graphical: isGraphical(file) };
  const line = [`"${escaped(file)}"`, ...args.map(batchArgument)].join(" ");
  return {
    file: env.ComSpec || "cmd.exe",
    args: ["/e:ON", "/v:OFF", "/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

function findCommand(name: string, cwd: string, path: string): string | undefined {
  const dirs = /[\\/:]/.test(name) ? [cwd] : path.split(";").map((dir) => dir.replaceAll('"', "")).filter(Boolean);
  // Without an extension the file itself is a script for another shell, as the `npm` beside `npm.cmd`.
  const names = EXTENSIONS.includes(win32.extname(name).toLowerCase()) ? [name] : EXTENSIONS.map((ext) => name + ext);
  return dirs.flatMap((dir) => names.map((file) => win32.resolve(cwd, dir, file))).find(isFile);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    // The aliases of the Microsoft Store run, and are links that cannot be followed.
    try {
      return !lstatSync(path).isDirectory();
    } catch {
      return false;
    }
  }
}

/** Read from the header of the program; false when it cannot be. */
function isGraphical(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const header = Buffer.alloc(4096);
    const size = readSync(fd, header, 0, header.length, 0);
    const pe = header.readUInt32LE(0x3c);
    return pe + 0x5e <= size && header.toString("latin1", pe, pe + 4) === "PE\0\0" && header.readUInt16LE(pe + 0x5c) === 2;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * An argument that a batch file gets, and may pass on with `%*`, as it is.
 * Inside quotes only `%` and `"` keep a meaning for cmd.exe.
 */
function batchArgument(arg: string): string {
  if (/[\0\r\n]/.test(arg)) throw new Error("a batch file cannot be given an argument that holds a line break");
  return PLAIN.test(arg) ? arg : `"${escaped(arg)}"`;
}

/** `%cd:~,%` expands to nothing, and leaves alone the `%` before it. */
const escaped = (text: string) =>
  text
    .replace(/(\\*)"/g, '$1$1""')
    .replace(/(\\+)$/, "$1$1")
    .replaceAll("%", "%%cd:~,%");
