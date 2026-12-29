/**
 * How to start a command on Windows, where Node finds only `.exe` and `.com`
 * files by their bare name, and refuses to start batch files such as `npm.cmd`
 * without a shell.
 */
import { statSync } from "node:fs";
import { win32 } from "node:path";

export interface WindowsCommand {
  file: string;
  args: string[];
  /** The arguments are already quoted. */
  windowsVerbatimArguments?: boolean;
}

const EXTENSIONS = [".com", ".exe", ".bat", ".cmd"];
const BATCH = /\.(bat|cmd)$/i;
/** What neither cmd.exe nor the C runtime gives a meaning to. */
const PLAIN = /^[\w#$*+\-./:?@\\]*[\w#$*+\-./:?@]$/;

/** `argv` as Node can start it. A command that is not found is left as it is, for Node to say so. */
export function windowsCommand(argv: string[], cwd = process.cwd(), env = process.env): WindowsCommand {
  const [name, ...args] = argv;
  const file = findCommand(name, cwd, env.PATH ?? "") ?? name;
  if (!BATCH.test(file)) return { file, args };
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
    return false;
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
