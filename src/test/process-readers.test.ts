/** The readers of processes of each system (#192), on recorded output and on the system that runs the tests. */
import { isRunning, tempDir, trackChild, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parsePs, parseWindowsList, PowerShellReader, processReader, ProcReader, PsReader, type JobProcess, type ProcessReader } from "../core/process-readers.js";
import { FootprintSampler, monotonicEpochMs } from "../core/footprint.js";
import type { Footprint } from "../shared/protocol.js";

const MIB = 1024 ** 2;

/** What `ps -A -o pid=,ppid=,pgid=,rss=,time=,lstart=` gave on macOS 15, a runner of GitHub, in the C locale and in UTC, cut to a few processes. */
const MACOS = [
  "    1     0     1  21312   0:03.97 Sat Dec 26 13:31:29 2026    ",
  "   82     1    82  25376   0:01.19 Sat Dec 26 13:31:32 2026    ",
  "  134     1   134    864   0:00.06 Sat Dec 26 13:31:32 2026    ",
  "  159     1   159  18432   0:10.43 Sat Dec 26 13:31:32 2026    ",
  "",
].join("\n");

test("macOS: ps gives the processes, their CPU time and their resident memory", () => {
  const booted = Date.parse("2026-12-26T13:31:29Z");
  assert.deepEqual(parsePs(MACOS), [
    { pid: 1, ppid: 0, pgid: 1, start: booted, ownMs: 3_970, reapedMs: 0, memory: 21312 * 1024 },
    { pid: 82, ppid: 1, pgid: 82, start: booted + 3_000, ownMs: 1_190, reapedMs: 0, memory: 25376 * 1024 },
    { pid: 134, ppid: 1, pgid: 134, start: booted + 3_000, ownMs: 60, reapedMs: 0, memory: 864 * 1024 },
    { pid: 159, ppid: 1, pgid: 159, start: booted + 3_000, ownMs: 10_430, reapedMs: 0, memory: 18432 * 1024 },
  ]);
  const cpuMs = (time: string) => parsePs(`  7  1  7  10 ${time} Fri Nov 27 10:00:02 2026\n`).map((p) => p.ownMs);
  assert.deepEqual([cpuMs("123:45.67"), cpuMs("1-02:03:04")], [[7_425_670], [93_784_000]], "long times, as macOS and other systems write them");
  assert.deepEqual(parsePs("ps: illegal option\n\n 12 1 12 4 0:00.00 -\n"), []);
});

/** What the script of the reader gave on Windows Server, a runner of GitHub, cut to a few processes. */
const WINDOWS = [
  "0 0 639338768490255950 6417812500 61440",
  "4 0 639338768490255950 75781250 40960",
  "844 708 639338768578794990 468750 2076672",
  "940 844 639338768582107020 21250000 5431296",
  "1064 940 639338768599913110 9062500 6955008\r",
  "",
].join("\n");

test("Windows: the list gives the processes, their CPU time and their private memory", () => {
  const listed = parseWindowsList(WINDOWS);
  assert.deepEqual(listed.slice(2).map(({ start: _, ...process }) => process), [
    { pid: 844, ppid: 708, ownMs: 46.875, reapedMs: 0, memory: 2_076_672 },
    { pid: 940, ppid: 844, ownMs: 2_125, reapedMs: 0, memory: 5_431_296 },
    { pid: 1064, ppid: 940, ownMs: 906.25, reapedMs: 0, memory: 6_955_008 },
  ]);
  assert.deepEqual([listed.length, listed[2].start < listed[3].start, Math.round(listed[3].start - listed[2].start)], [5, true, 331]);
  assert.throws(() => parseWindowsList("FAILED Access denied \r\n"), /cannot list the processes: Access denied/);
});

/** One reading after another of a reader without a process that lasts. */
const readerOf = (...readings: JobProcess[][]): ProcessReader => ({ memory: "private", share: 1, read: async () => readings.shift()! });

test("a system without process groups nor reaped time gives the figures of a job from its descendants", async () => {
  const [, , , parent, child] = parseWindowsList(WINDOWS);
  let now = 0;
  const other = { ...parent, pid: 9, ppid: 1, ownMs: 0, memory: 900 * MIB };
  const later = { ...child, ownMs: child.ownMs + 2_000 };
  const sampler = new FootprintSampler(readerOf([parent, child, other], [parent, later, { ...other, ownMs: 9_000 }], [{ ...parent, ownMs: parent.ownMs + 1_000 }, other]), () => now);
  const job = [{ requestId: "r", pid: parent.pid, pgid: parent.pid }];
  await sampler.sample(job);
  now = 2_000;
  assert.deepEqual((await sampler.sample(job)).get("r"), { cores: 1, sampledMs: 2_000, memoryBytes: parent.memory! + child.memory!, memory: "private" });
  now = 4_000;
  assert.equal((await sampler.sample(job)).get("r")!.cores, 0.75, "what an ended process used stays counted");
});

// ------------------------------------------------------- the system of the tests

const READERS: [string, () => ProcessReader, boolean][] = [
  ["the reader of this system", processReader, true],
  ["ps", () => new PsReader(), process.platform !== "win32" && spawnSync("ps", ["-o", "lstart="]).status === 0],
];
for (const [name, make, here] of READERS) {
  test(`${name} finds a process, its CPU time and its memory`, { skip: here ? false : "not on this system" }, async (t) => {
    const script = "const kept = Buffer.alloc(200 << 20, 1); while (process.cpuUsage().user < 2e6); process.stdout.write(JSON.stringify(process.cpuUsage())); setTimeout(() => process.exit(kept[0]), 60000)";
    const child = trackChild(spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] }), t);
    const { user, system } = JSON.parse(String((await once(child.stdout!, "data"))[0]));
    const reader = make();
    t.after(() => reader.close?.());
    const started = performance.now();
    const read = await reader.read(() => false, true);
    const found = read.find(({ pid }) => pid === child.pid);
    assert.ok(found, "the process is listed");
    if (name === "ps") assert.deepEqual(read.filter(({ ppid }) => ppid === process.pid), [found], "ps leaves itself out");
    const memory = reader.memoryOfJob?.()([found]) ?? found.memory!;
    t.diagnostic(`${JSON.stringify(found)}, ${Math.round(memory / MIB)} MiB ${reader.memory}, for ${user / 1000} + ${system / 1000} ms, read in ${Math.round(performance.now() - started)} ms`);
    assert.equal(found.ppid, process.pid);
    const told = (user + system) / 1000;
    // The ps of Linux gives whole seconds.
    assert.ok(Math.abs(found.ownMs - told) < Math.max(told * 0.1, 1_000 * Number(reader instanceof PsReader && process.platform === "linux")), `${found.ownMs} ms`);
    assert.ok(memory > 200 * MIB && memory < 400 * MIB, `${memory} bytes`);
    const again = (await reader.read(() => true, true)).find(({ pid }) => pid === child.pid);
    assert.equal(again?.start, found.start);
  });
}

/** Two processes at work for 4 s, each holding 100 MiB, started by a third, and what they used in the end. */
const JOB = `
const busy = "const kept = Buffer.alloc(100 << 20, 1); const end = Date.now() + 4000; while (Date.now() < end); const { user, system } = process.cpuUsage(); process.stdout.write(JSON.stringify((user + system) / 1000)); setTimeout(() => process.exit(kept[0]), 60000)";
for (let i = 0; i < 2; i++) require("node:child_process").spawn(process.execPath, ["-e", busy], { stdio: ["ignore", "pipe", "inherit"] }).stdout.on("data", (ms) => console.log(String(ms)));
`;

test("a job of several processes on this system has the figures that they tell themselves", async (t) => {
  const job = trackChild(spawn(process.execPath, ["-e", JOB], { stdio: ["ignore", "pipe", "inherit"], detached: process.platform !== "win32" }), t);
  const told: number[] = [];
  job.stdout!.on("data", (lines) => told.push(...String(lines).trim().split("\n").map(Number)));
  const reader = processReader();
  t.after(() => reader.close?.());
  const sampler = new FootprintSampler(reader);
  const jobs = [{ requestId: "r", pid: job.pid!, startedAt: monotonicEpochMs() }];
  let footprint: Footprint | undefined;
  for (let last = false; !last; ) {
    last = told.length === 2;
    footprint = (await sampler.sample(jobs)).get("r");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const processes = (await reader.read(() => false, true)).filter(({ ppid }) => ppid === job.pid).map(({ pid }) => pid);
  for (const pid of processes) process.kill(pid);
  const cpuMs = footprint!.cores * footprint!.sampledMs;
  const expected = told[0] + told[1];
  t.diagnostic(`${Math.round(cpuMs)} ms for ${Math.round(expected)} ms, ${Math.round(footprint!.memoryBytes / MIB)} MiB ${footprint!.memory} for 200 MiB held`);
  assert.ok(Math.abs(cpuMs / expected - 1) < 0.1, `${cpuMs} ms for ${expected}`);
  assert.ok(footprint!.memoryBytes > 200 * MIB && footprint!.memoryBytes < 400 * MIB, `${footprint!.memoryBytes} bytes`);
});

test("a reader that cannot run fails, and says why", async (t) => {
  await assert.rejects(new ProcReader({ procRoot: "/nonexistent" }).read(() => false, true), /\/nonexistent cannot be read/);
  await assert.rejects(new PowerShellReader("/nonexistent/powershell").read(), /PowerShell did not start/);
  const path = process.env.PATH;
  t.after(() => (process.env.PATH = path));
  process.env.PATH = "/nonexistent";
  await assert.rejects(new PsReader().read(), /ps gave no process/);
});

test("PowerShell that ends at once is a failure, and is started again for the next reading", { skip: process.platform === "win32" && "a shell stands for PowerShell" }, async (t) => {
  const command = join(tempDir("ll-powershell-", t), "powershell");
  writeFileSync(command, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const reader = new PowerShellReader(command);
  for (let i = 0; i < 2; i++) await assert.rejects(reader.read(), /PowerShell ended/);
});

test("PowerShell that ends between two readings is started again for the next one", { skip: process.platform === "win32" && "a shell stands for PowerShell" }, async (t) => {
  const command = join(tempDir("ll-powershell-", t), "powershell");
  writeFileSync(command, '#!/bin/sh\nread line\necho "$$ 1 10000 10000 1"\necho END\nread line\n', { mode: 0o755 });
  const reader = new PowerShellReader(command);
  t.after(() => reader.close());
  const [{ pid }] = await reader.read();
  process.kill(pid, "SIGKILL");
  await until("it has ended", () => !isRunning(pid));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.notEqual((await reader.read())[0].pid, pid);
});
