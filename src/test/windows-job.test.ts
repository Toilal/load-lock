/** How jobs start on Windows: the command is found, its arguments kept, its output whole, and no window opens. */
import { type CleanupScope, cliMainPath, type DaemonHandle, isRunning, runCli, startDaemon, tempDir, trackChild, until } from "./testutil.js";
import { connectMcp } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { jobSettled, startJobUnderPermit } from "../shared/run-job.js";
import { windowsCommand } from "../shared/windows-command.js";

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

test("a command whose caller goes before it knows of its start does not run on", windows, async (t) => {
  const dir = tempDir("ll-orphan-", t);
  const pidFile = join(dir, "pid");
  writeFileSync(join(dir, "job.js"), longRun(pidFile));
  const launcher = pathToFileURL(join(dirname(cliMainPath), "..", "shared", "windows-launcher.js")).href;
  // Killed as it is about to write `at`: the order to start, or that it knows of the start. The shell is what Windows would end alone.
  const caller = (at: string) => `import { Socket } from "node:net"; import { existsSync } from "node:fs"; import { launchOnWindows } from ${JSON.stringify(launcher)};
    const write = Socket.prototype.write;
    Socket.prototype.write = function (data, ...rest) {
      if (!String(data).startsWith(${JSON.stringify(at)})) return write.call(this, data, ...rest);
      while (${at === '"read"'} && !existsSync(${JSON.stringify(pidFile)}));
      process.kill(process.pid, "SIGKILL");
    };
    await launchOnWindows(${JSON.stringify(`"${process.execPath}" "${join(dir, "job.js")}"`)}, { env: process.env, stdio: "ignore", inTerminal: false });`;
  const goes = (at: string) => spawnSync(process.execPath, ["--input-type=module", "-e", caller(at)], { encoding: "utf8", timeout: 10_000 });

  assert.equal(goes('{"launch"').status, 1);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(existsSync(pidFile), false);
  const during = goes('"read"');
  assert.equal(during.status, 1, during.stderr);
  const command = await pidIn(pidFile);
  await until("the command has ended", () => !isRunning(command));
});

const RUN_PS1 = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"];

/** `load-lock run` in a terminal, whose console is hidden; gives the pid of the run once its job is tracked. */
async function runInTerminal(t: CleanupScope, d: DaemonHandle, args: string[], ps1 = ""): Promise<{ runner: number; job: number }> {
  const line = `"${process.execPath}" "${cliMainPath}" run --reason test ${args.map((arg) => `"${arg}"`).join(" ")} <CONIN$ >CONOUT$`;
  const dir = tempDir("ll-console-", t);
  writeFileSync(join(dir, "run.cmd"), `@${line}\r\n`);
  writeFileSync(join(dir, "console.ps1"), `${ps1}; cmd.exe /d /c "${join(dir, "run.cmd")}"`);
  const [file, ...rest] = ps1 ? ["powershell.exe", ...RUN_PS1, join(dir, "console.ps1")] : ["cmd.exe", "/d", "/c", join(dir, "run.cmd")];
  trackChild(spawn(file, rest, { env: d.env, stdio: "ignore", windowsHide: true }), t);
  await until("the job is tracked", async () => (await holdersOf(d))[0]?.pid !== undefined, 60_000);
  const [{ opKey, pid: job }] = await holdersOf(d);
  t.after(async () => {
    if (isRunning(job)) process.kill(job);
  });
  return { runner: Number(/-(\d+)$/.exec(opKey)![1]), job };
}

for (const [kind, argv] of [["a program", [process.execPath, "build.js"]], ["a shell line", ["job.cmd"]]] as const) test(`in a terminal, ${kind} shares the console, and holds its permit when load-lock run is killed`, windows, async (t) => {
  const d = await startDaemon(t);
  const dir = tempDir("ll-terminal-", t);
  const [script, pidFile, ttyFile] = [join(dir, "job.js"), join(dir, "pid"), join(dir, "tty")];
  writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(ttyFile)}, String(process.stdin.isTTY)); ${longRun(pidFile)}`);
  // What Node starts through a shell is what Windows leaves running when it ends the rest.
  writeFileSync(join(dir, "build.js"), `require("child_process").spawnSync(${JSON.stringify(`"${process.execPath}" "${script}"`)}, { shell: true, stdio: "inherit" })`);
  writeFileSync(join(dir, "job.cmd"), `@"${process.execPath}" "${script}"\r\n`);
  const { runner, job } = await runInTerminal(t, d, ["--cwd", dir, "--", ...argv]);
  const command = await pidIn(pidFile);
  assert.equal(readFileSync(ttyFile, "utf8"), "true");

  process.kill(runner, "SIGKILL");
  await until("the run is gone", () => !isRunning(runner));
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.ok(isRunning(command));
  assert.equal((await holdersOf(d)).length, 1, "held across sweeps");
  spawnSync("taskkill", ["/PID", String(job), "/T", "/F"]);
  await until("the command has ended", () => !isRunning(command));
  await until("the permit is released", async () => (await holdersOf(d)).length === 0);
});

test("in a terminal, a command has its working directory, even on the network, and its exit code is told", windows, async (t) => {
  const d = await startDaemon(t);
  const dir = tempDir("ll-cwd-", t);
  const share = `\\\\127.0.0.1\\${dir.replace(":", "$")}`;
  // Node looks for one up to the root of the share, which it cannot read.
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(dir, "job.js"), 'require("fs").writeFileSync("cwd", process.cwd()); setTimeout(() => process.exit(7), 1500)');
  for (const cwd of existsSync(share) ? [dir, share] : [dir]) {
    const status = join(dir, "status");
    rmSync(status, { force: true });
    await runInTerminal(t, d, ["--status-file", status, "--cwd", cwd, "--", process.execPath, "job.js"]);
    await until("the exit code is told", () => existsSync(status) && /exitCode/.test(readFileSync(status, "utf8")));
    assert.equal(JSON.parse(readFileSync(status, "utf8")).exitCode, 7);
    assert.equal(readFileSync(join(dir, "cwd"), "utf8").toLowerCase(), cwd.toLowerCase());
    await until("the permit is released", async () => (await holdersOf(d)).length === 0);
  }
  const lost = await runCli(d, ["run", "--reason", "test", "--cwd", join(dir, "none"), "--", "node", "x"]);
  assert.match(lost.stderr, /the working directory ".*none" does not exist or cannot be entered; the permit was released/);
});

test("Ctrl+C in a terminal reaches the command, whose exit code is still told", windows, async (t) => {
  const d = await startDaemon(t);
  const dir = tempDir("ll-ctrl-c-", t);
  const [script, pidFile, status] = [join(dir, "job.js"), join(dir, "pid"), join(dir, "status")];
  // Compiled beforehand, as that takes half a minute on the CI.
  const dll = join(dir, "console.dll");
  const members = '[DllImport("kernel32.dll")]public static extern bool GenerateConsoleCtrlEvent(uint e, uint g);[DllImport("kernel32.dll")]public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);';
  writeFileSync(join(dir, "build.ps1"), `Add-Type -Namespace W -Name K -OutputAssembly '${dll}' -MemberDefinition '${members}'`);
  const built = spawnSync("powershell.exe", [...RUN_PS1, join(dir, "build.ps1")], { encoding: "utf8", windowsHide: true });
  assert.ok(existsSync(dll), built.stderr);
  // A process may be born deaf to Ctrl+C, as are then those it starts: the console is given to one that hears it.
  const api = `Add-Type -Path '${dll}'`;
  writeFileSync(join(dir, "ctrl-c.ps1"), `${api}; [W.K]::GenerateConsoleCtrlEvent(0, 0)`);
  const pressed = JSON.stringify([...RUN_PS1, join(dir, "ctrl-c.ps1")]);
  writeFileSync(script, `process.on("SIGINT", () => setTimeout(() => process.exit(5), 700)); ${longRun(pidFile)}
    setTimeout(() => require("child_process").spawn("powershell.exe", ${pressed}, { stdio: "ignore" }), 500);`);
  await runInTerminal(t, d, ["--status-file", status, "--", process.execPath, script], `${api}; [void][W.K]::SetConsoleCtrlHandler([IntPtr]::Zero, $false)`);
  const command = await pidIn(pidFile);
  await until("the command has ended", () => !isRunning(command), 60_000);
  await until("the exit code is told", () => existsSync(status) && /exitCode/.test(readFileSync(status, "utf8")));
  assert.equal(JSON.parse(readFileSync(status, "utf8")).exitCode, 5);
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
  const print = "console.log(process.argv.length, process.env.BUN_BE_BUN, process.env.LOAD_LOCK_LAUNCHER, process.env.LL_TEST)";
  process.env.LL_TEST = "kept";
  t.after(() => delete process.env.LL_TEST);
  const { entry } = await client.request<any>("acquire", { agentId: "test", opKey: "removed", reason: "test", cwd: process.cwd() });
  const job = await removed.startJobUnderPermit(client, entry.permitToken, ["node", "-e", print, ...paths]);
  await removed.jobSettled(job);
  assert.equal(job.output!.tail().trim(), "1101 undefined undefined kept");
});

test("a command and its environment may hold the line separators of Unicode", windows, async (t) => {
  const d = await startDaemon(t);
  const env = { ...d.env, LL_TEST: "a\u2028b\u2029c" };
  const print = "console.log(JSON.stringify([process.argv[1], process.env.LL_TEST]))";
  const res = await runCli({ env }, run("node", "-e", print, "d\u2028e"));
  assert.deepEqual(JSON.parse(res.stdout || "null"), ["d\u2028e", env.LL_TEST], res.stderr);
  const missing = await runCli({ env }, run("no\u2028command", "x"));
  assert.match(missing.stderr, /ENOENT; the permit was released/);
});

test("a relative working directory is that of the caller, not of the launcher", windows, async (t) => {
  const client = (await startDaemon(t)).client();
  const { entry } = await client.request<any>("acquire", { agentId: "test", opKey: "relative", reason: "test", cwd: process.cwd() });
  const job = await startJobUnderPermit(client, entry.permitToken, "cd", { cwd: "dist" });
  await jobSettled(job);
  assert.equal(job.output!.tail().trim(), join(process.cwd(), "dist"));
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
