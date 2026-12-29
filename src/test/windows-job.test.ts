/** How jobs start on Windows: the command is found, its arguments kept, its output whole, and no window opens. */
import { cliMainPath, isRunning, runCli, startDaemon, tempDir, trackChild, until } from "./testutil.js";
import { connectMcp } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jobSettled, startJobUnderPermit } from "../shared/run-job.js";
import { windowsCommand } from "../shared/windows-command.js";

const windows = { skip: process.platform !== "win32" && "Windows only" };
const run = (...argv: string[]) => ["run", "--reason", "test", "--", ...argv];
const AWKWARD = ["a b", "", 'say "hi"', "50%", "%PATH%", "a&b|c>d<e^f", "!x!", "(y)", "end\\", "end \\", 'x\\"y', "é"];
const PRINT_ARGS = "console.log(JSON.stringify(process.argv.slice(2)))";

test("a command that is not found is left for Node to refuse", () => {
  assert.deepEqual(windowsCommand(["no-such-command", "a b"], "C:\\", { PATH: "" }), { file: "no-such-command", args: ["a b"] });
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
  const code = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000)`;
  const runner = trackChild(spawn(process.execPath, [cliMainPath, ...run("node", "-e", code)], { env: d.env, stdio: "ignore" }), t);
  await until("the command runs", () => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "");
  const command = Number(readFileSync(pidFile, "utf8"));
  const holders = async () => (await d.client().request<any>("status")).pools[0].holders;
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
