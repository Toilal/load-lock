/** How jobs start on Windows: the command is found, its arguments kept, its output whole, and no window opens. */
import { type CleanupScope, cliMainPath, type DaemonHandle, isRunning, runCli, startDaemon, tempDir, trackChild, until } from "./testutil.js";
import { connectMcp } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { jobSettled, startJobUnderPermit } from "../shared/run-job.js";
import { windowsCommand } from "../shared/windows-command.js";
import { LAUNCHER_ARGS, launcherEnv, type LauncherOrder } from "../shared/windows-launcher.js";

const windows = { skip: process.platform !== "win32" && "Windows only" };
const run = (...argv: string[]) => ["run", "--reason", "test", "--", ...argv];
const AWKWARD = ["a b", "", 'say "hi"', "50%", "%PATH%", "a&b|c>d<e^f", "!x!", "(y)", "end\\", "end \\", 'x\\"y', "é"];
/** A command that writes its pid in `file`, then runs for 30 s. */
const longRun = (file: string) => `require("fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setTimeout(() => {}, 30000)`;
const pidIn = async (file: string): Promise<number> => {
  await until("the command runs", () => existsSync(file) && readFileSync(file, "utf8") !== "");
  return Number(readFileSync(file, "utf8"));
};
const holdersOf = async (d: DaemonHandle) => (await d.client().request<any>("status")).pools[0].holders;
const PRINT_ARGS = "console.log(JSON.stringify(process.argv.slice(2)))";

test("a command that is not found is left for Node to refuse", () => {
  assert.deepEqual(windowsCommand(["no-such-command", "a b"], "C:\\", { PATH: "" }), { file: "no-such-command", args: ["a b"], graphical: false });
});

const aliases = process.env.PATH?.split(";").find((dir) => /\\WindowsApps\\?$/i.test(dir)) ?? "";
const alias = process.platform === "win32" && existsSync(aliases) ? readdirSync(aliases).find((name) => name.endsWith(".exe") && !readable(join(aliases, name))) : undefined;

function readable(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

test("an alias of the Microsoft Store is taken before a later program of the same name", { skip: !alias && "no alias on this machine" }, (t) => {
  const later = tempDir("ll-later-", t);
  writeFileSync(join(later, alias!), "");
  assert.equal(windowsCommand([alias!.slice(0, -4), "x"], later, { PATH: `${aliases};${later}` }).file, join(aliases, alias!));
  assert.equal(windowsCommand([alias!.slice(0, -4), "x"], later, { PATH: `${join(later, "none")};${later}` }).file, join(later, alias!));
});

test("an entry of PATH that cannot be read is passed over", windows, (t) => {
  const later = tempDir("ll-after-", t);
  writeFileSync(join(later, "tool.cmd"), "");
  const { args } = windowsCommand(["tool", "x"], later, { PATH: `\\\\127.0.0.1\\no-such-share;\\\\.\\pipe;${later}` });
  assert.ok(args.at(-1)?.includes(join(later, "tool.cmd")), String(args));
});

test("a job killed by a process that exits at once ends", windows, async (t) => {
  const sleep = trackChild(spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" }), t);
  const transport = pathToFileURL(join(dirname(cliMainPath), "..", "shared", "transport.js")).href;
  const script = `import { killProcessGroup } from ${JSON.stringify(transport)}; killProcessGroup(${sleep.pid}, "SIGKILL"); process.exit(0);`;
  assert.equal(spawnSync(process.execPath, ["--input-type=module", "-e", script]).status, 0);
  await until("the job has ended", () => !isRunning(sleep.pid!));
});

test("a command found by its bare name runs, with its output and its exit code", windows, async (t) => {
  const d = await startDaemon(t);
  const npm = await runCli(d, run("npm", "--version"));
  assert.match(npm.stdout, /^\d+\.\d+\.\d+/, npm.stderr);
  assert.equal(npm.code, 0);
  assert.equal((await runCli(d, run("node", "-e", "process.exit(7)"))).code, 7);
  const missing = await runCli(d, run("no-such-command", "an argument"));
  assert.equal(missing.code, 127);
  assert.match(missing.stderr, /spawn no-such-command ENOENT; the permit was released/);
  const noProgram = join(tempDir("ll-no-program-", t), "broken.exe");
  writeFileSync(noProgram, "not a program");
  const broken = await runCli(d, run(noProgram, "an argument"));
  assert.equal(broken.code, 127);
  assert.match(broken.stderr, /cannot start command: spawn \w+; the permit was released/);
});

test("a batch file passes on its arguments as they were given", windows, async (t) => {
  const d = await startDaemon(t);
  const dir = tempDir("ll-batch-", t);
  writeFileSync(join(dir, "args.js"), PRINT_ARGS);
  writeFileSync(join(dir, "my shim.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0args.js" %*\r\n`);
  const res = await runCli(d, run(join(dir, "my shim"), ...AWKWARD));
  assert.deepEqual(JSON.parse(res.stdout), AWKWARD, res.stderr);
  const refused = await runCli(d, run(join(dir, "my shim.cmd"), "a\nb"));
  assert.match(refused.stderr, /cannot be given an argument that holds a line break; the permit was released/);
});

test("run_with_permit gives the output of the programs that the command starts, which share a hidden console", windows, async (t) => {
  const d = await startDaemon(t);
  const client = await connectMcp(t, d);
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text);
  const script = join(tempDir("ll-console-", t), "console.ps1");
  writeFileSync(
    script,
    `Add-Type 'using System;using System.Runtime.InteropServices;public class W{[DllImport("kernel32.dll")]public static extern IntPtr GetConsoleWindow();[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);}'
$h = [W]::GetConsoleWindow(); "console $($h -ne 0) visible $([W]::IsWindowVisible($h))"`,
  );
  const { permit_token } = await call("acquire", { reason: "test", op_key: "console" });
  const res = await call("run_with_permit", {
    permit_token,
    command: `npm --version && powershell -NoProfile -ExecutionPolicy Bypass -File "${script}" && exit 7`,
    wait: true,
  });
  assert.equal(res.exit_code, 7, JSON.stringify(res));
  assert.match(res.output_tail, /^\d+\.\d+\.\d+\s+console True visible False\s*$/);
});

test("a job settles once it has ended, as the MCP server waits for before it exits", windows, async (t) => {
  const client = (await startDaemon(t)).client();
  for (const command of ["exit 3", ["node", "-e", "process.exit(3)"]]) {
    const { entry } = await client.request<any>("acquire", { agentId: "test", opKey: "settle", reason: "test", cwd: process.cwd() });
    const job = await startJobUnderPermit(client, entry.permitToken, command);
    await jobSettled(job);
    assert.deepEqual([job.exitCode, job.permitReleased], [3, true]);
  }
});

test("a job outlives the process that started it, and ends with its launcher", windows, async (t) => {
  const d = await startDaemon(t);
  const pidFile = join(tempDir("ll-outlive-", t), "pid");
  const runner = trackChild(spawn(process.execPath, [cliMainPath, ...run("node", "-e", longRun(pidFile))], { env: d.env, stdio: "ignore" }), t);
  const command = await pidIn(pidFile);
  const holders = () => holdersOf(d);
  await until("the job is tracked", async () => (await holders())[0]?.pid !== undefined);
  const [{ pid }] = await holders();
  t.after(() => isRunning(pid) && process.kill(pid));

  runner.kill("SIGKILL");
  await until("the runner is gone", () => !isRunning(runner.pid!));
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.ok(isRunning(command));
  assert.equal((await holders()).length, 1, "held across sweeps");
  process.kill(pid);
  await until("the command has ended", () => !isRunning(command));
  await until("the permit is released", async () => (await holders()).length === 0);
});

/** A launcher as startJobUnderPermit starts it, ready for its order. */
async function readyLauncher(t: CleanupScope) {
  const launcher = trackChild(spawn(process.execPath, LAUNCHER_ARGS, { env: launcherEnv(process.env), detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] }), t);
  assert.deepEqual(await once(launcher, "message"), ["ready", undefined]);
  return { launcher, tell: (order: LauncherOrder) => launcher.send(order), exited: once(launcher, "exit") };
}

test("a command whose caller goes before it knows of its start does not run on", windows, async (t) => {
  const before = await readyLauncher(t);
  before.launcher.disconnect();
  await before.exited;

  const during = await readyLauncher(t);
  const dir = tempDir("ll-orphan-", t);
  const pidFile = join(dir, "pid");
  writeFileSync(join(dir, "job.js"), longRun(pidFile));
  // Started by a shell, which Windows would end alone with the launcher.
  during.tell({ launch: `"${process.execPath}" "${join(dir, "job.js")}"`, env: process.env });
  const command = await pidIn(pidFile);
  during.launcher.disconnect();
  await during.exited;
  await until("the command has ended", () => !isRunning(command));
});

test("in a terminal, a command shares the console, and all that it started ends with load-lock run", windows, async (t) => {
  const d = await startDaemon(t);
  const dir = tempDir("ll-terminal-", t);
  const [script, pidFile, ttyFile] = [join(dir, "job.js"), join(dir, "pid"), join(dir, "tty")];
  writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(ttyFile)}, String(process.stdin.isTTY)); ${longRun(pidFile)}`);
  writeFileSync(join(dir, "job.cmd"), `@"${process.execPath}" "${script}"\r\n`);
  // cmd.exe has a console of its own here, hidden, and gives it to the run.
  const line = `""${process.execPath}" "${cliMainPath}" run --reason test -- "${join(dir, "job.cmd")}" x <CONIN$ >CONOUT$"`;
  trackChild(spawn("cmd.exe", ["/d", "/s", "/c", line], { env: d.env, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true }), t);
  const command = await pidIn(pidFile);
  assert.equal(readFileSync(ttyFile, "utf8"), "true");
  await until("the job is tracked", async () => (await holdersOf(d))[0]?.pid !== undefined);
  const [{ opKey }] = await holdersOf(d);
  process.kill(Number(/-(\d+)$/.exec(opKey)![1]), "SIGKILL");
  await until("the program started by the batch file has ended", () => !isRunning(command));
  await until("the permit is released", async () => (await holdersOf(d)).length === 0);
});

test("a job starts from a copy that was removed since, sees nothing of the launcher, and may have a long command line", windows, async (t) => {
  const client = (await startDaemon(t)).client();
  const copy = tempDir("ll-removed-", t);
  writeFileSync(join(copy, "package.json"), '{ "type": "module" }');
  cpSync(join(dirname(cliMainPath), "..", "shared"), join(copy, "shared"), { recursive: true });
  const removed = (await import(pathToFileURL(join(copy, "shared", "run-job.js")).href)) as typeof import("../shared/run-job.js");
  rmSync(join(copy, "shared"), { recursive: true });

  const paths = Array.from({ length: 1_100 }, (_, i) => `C:\\repo\\src\\a\\b${i}.ts`);
  const print = "console.log(process.argv.length, process.env.BUN_BE_BUN, process.env.NODE_CHANNEL_FD, process.env.LL_TEST)";
  process.env.LL_TEST = "kept";
  t.after(() => delete process.env.LL_TEST);
  const { entry } = await client.request<any>("acquire", { agentId: "test", opKey: "removed", reason: "test", cwd: process.cwd() });
  const job = await removed.startJobUnderPermit(client, entry.permitToken, ["node", "-e", print, ...paths]);
  await removed.jobSettled(job);
  assert.equal(job.output!.tail().trim(), "1101 undefined undefined kept");
});

test("a program with windows shows them, given as a command or in a shell line", windows, async (t) => {
  const d = await startDaemon(t);
  const dir = tempDir("ll-window-", t);
  const [exe, seen] = [join(dir, "window.exe"), join(dir, "seen")];
  const source = `using System;using System.Runtime.InteropServices;public class P{
[DllImport("user32.dll",CharSet=CharSet.Unicode)]static extern IntPtr CreateWindowExW(int x,string c,string n,int s,int l,int t,int w,int h,IntPtr p,IntPtr m,IntPtr i,IntPtr a);
[DllImport("user32.dll")]static extern bool ShowWindow(IntPtr h,int c);[DllImport("user32.dll")]static extern bool IsWindowVisible(IntPtr h);
public static void Main(string[] a){var h=CreateWindowExW(0,"STATIC","load-lock test",0xCF0000,0,0,200,80,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero);ShowWindow(h,1);System.IO.File.WriteAllText(a[0],h!=IntPtr.Zero&&IsWindowVisible(h)?"visible":"hidden");}}`;
  const built = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Add-Type -OutputType WindowsApplication -OutputAssembly '${exe}' -TypeDefinition ([Console]::In.ReadToEnd())`], { input: source, encoding: "utf8", windowsHide: true });
  assert.ok(existsSync(exe), built.stderr);
  for (const argv of [[exe, seen], [`"${exe}" "${seen}"`]]) {
    rmSync(seen, { force: true });
    assert.equal((await runCli(d, run(...argv))).code, 0);
    await until("the window was shown", () => existsSync(seen) && readFileSync(seen, "utf8") !== "");
    assert.equal(readFileSync(seen, "utf8"), "visible");
  }
});
