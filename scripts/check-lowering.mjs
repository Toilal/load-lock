#!/usr/bin/env node
/**
 * Checks on a real systemd desktop that a lowered job gives way to a program of another terminal, and gets its weight
 * back: `npm run build`, then `node scripts/check-lowering.mjs`. Run by hand, it takes about 90 s, on two processors
 * only. Its daemon and its jobs live in a temporary directory; its units are named load-lock-check-* and
 * load-lock-req_*, and are gone at the end. The shortage is the real one; with `--busy-machine`, for one that other
 * programs keep short of CPU, the daemon is told that it has ended with the other program. With `--stop`, the job is
 * stopped while it is lowered instead.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dist = join(import.meta.dirname, "..", "dist");
const dir = mkdtempSync(join(tmpdir(), "load-lock-check-"));
const allowed = /^Cpus_allowed_list:\s*(\S+)$/m.exec(readFileSync("/proc/self/status", "utf8"))[1].split(",").flatMap((range) => {
  const [first, last = first] = range.split("-").map(Number);
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
});
const cpus = allowed.slice(-2).join();
const busyMachine = process.argv.includes("--busy-machine");
if (availableParallelism() < 4) console.log("note: this takes a large part of so small a machine");
const env = { ...process.env, HOME: dir, LOAD_LOCK_STATE_DIR: join(dir, "state"), LOAD_LOCK_SOCKET: join(dir, "socket"), LOAD_LOCK_AGENT_ID: "check", LOAD_LOCK_LOWER_PRIORITY: "on" };
const children = [];
const start = (unit, ...command) => {
  const scope = ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=load-lock-check-${process.pid}-${unit}`, "taskset", "-c", cpus, ...command];
  const child = spawn(scope[0], scope.slice(1), { env, stdio: ["ignore", "pipe", "inherit"], detached: true });
  child.output = "";
  child.stdout.on("data", (text) => (child.output += text));
  child.ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve(code ?? signal)));
  children.push(child);
  return child;
};
const cli = (...args) => execFileSync(process.execPath, [join(dist, "cli", "main.js"), ...args], { env, encoding: "utf8" });
const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
const until = async (what, seconds, test) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(0.5)) if (test()) return;
  throw new Error(`not within ${seconds} s: ${what}`);
};
const groupOf = (pid) => readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().split("::")[1];
const used = (pids) => pids.reduce((sum, pid) => sum + readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ").slice(11, 13).reduce((a, b) => a + Number(b), 0), 0);
/** The share of the two processors that each set of processes gets. */
const shares = async (what, sets) => {
  const before = sets.map(used);
  const at = performance.now();
  await sleep(5);
  const percent = sets.map((pids, i) => Math.round((used(pids) - before[i]) / ((performance.now() - at) / 1000) / cpus.split(",").length));
  console.log(`${what.padEnd(46)} ${percent.map((n) => `${n}%`).join("  ")}`);
  return percent;
};
const spin = "while (true);";
/** Two busy processes; the first writes their pids, and starts another one once `more` exists. */
const busy = (name, exit) => `const { spawn } = require("child_process"), fs = require("fs");
  const spinner = () => spawn(process.execPath, ["-e", "${spin}"], { stdio: "ignore" });
  const pids = [spinner(), spinner()]; fs.writeFileSync("${dir}/${name}", pids.map((p) => p.pid).join());
  console.log("output of ${name}");
  const timer = setInterval(() => {
    if (fs.existsSync("${dir}/${name}.more")) { fs.rmSync("${dir}/${name}.more"); pids.push(spinner()); fs.writeFileSync("${dir}/${name}.third", String(pids[2].pid)); }
    if (fs.existsSync("${dir}/${name}.end")) { pids.forEach((p) => p.kill()); clearInterval(timer); process.exitCode = ${exit}; }
  }, 100);`;
const pidsOf = (name) => {
  try {
    return readFileSync(join(dir, name), "utf8").split(",").filter(Boolean).map(Number);
  } catch {
    return [];
  }
};
const failures = [];
let scope;
const check = (what, holds) => {
  console.log(`${holds ? "ok  " : "FAIL"} ${what}`);
  if (!holds) failures.push(what);
};
const status = () => JSON.parse(cli("status", "--json")).pools[0].holders;

try {
  console.log(`processors ${cpus}, load of the machine ${loadavg()[0].toFixed(1)}`);
  const core = (name) => JSON.stringify(pathToFileURL(join(dist, "core", name)).href);
  writeFileSync(join(dir, "worker.mjs"), `import { existsSync } from "node:fs"; import { parentPort } from "node:worker_threads";
    import { LinuxCpu } from ${core("cpu-shortage.js")}; import { followJobs } from ${core("footprint-worker.js")};
    import { waysOf } from ${core("lowering-ways.js")}; import { processReader } from ${core("process-readers.js")};
    const real = new LinuxCpu();
    const cpu = { reset: () => real.reset(), read: () => { const figure = real.read(); return figure && existsSync("${dir}/app.end") ? { ...figure, state: "enough" } : figure; } };
    parentPort.on("message", followJobs(processReader(), (sampled) => parentPort.postMessage(sampled), { cpu, ways: waysOf() }));`);
  writeFileSync(join(dir, "daemon.mjs"), `import { Daemon } from ${core("daemon.js")};
    await new Daemon({ stateDir: process.argv[3], socket: process.argv[5], footprintWorker: new URL("./worker.mjs", import.meta.url) }).start();`);
  const daemon = start("daemon", process.execPath, busyMachine ? join(dir, "daemon.mjs") : join(dist, "core", "daemon-main.js"), "--state-dir", env.LOAD_LOCK_STATE_DIR, "--socket", env.LOAD_LOCK_SOCKET);
  await sleep(1);
  const job = start("job", process.execPath, join(dist, "cli", "main.js"), "run", "--op-key", "job", "--reason", "job", "--", process.execPath, "-e", busy("job", 7));
  await until("the job runs", 10, () => pidsOf("job").length === 2);
  const terminal = groupOf(job.pid);
  const app = start("app", process.execPath, "-e", busy("app", 0));
  await until("the other program runs", 10, () => pidsOf("app").length === 2);
  const [ours, others] = [pidsOf("job"), pidsOf("app")];
  await shares("same weight: job, other program", [ours, others]);
  await until("the job is lowered", 40, () => status()[0]?.lowered);
  const [{ lowered, requestId, pid }] = status();
  scope = `load-lock-${requestId}.scope`;
  check(`lowered by its weight (${lowered.how})`, lowered.how === "cpu_weight");
  check("all its processes are in a scope of its own", [pid, ...ours].every((p) => groupOf(p).endsWith(`/${scope}`)));
  check("what started it, the other program and the daemon stay where they were", groupOf(job.pid) === terminal && others.every((p) => groupOf(p) === groupOf(app.pid)) && groupOf(daemon.pid).includes("-daemon"));
  writeFileSync(join(dir, "job.more"), "");
  await until("it starts another process", 5, () => pidsOf("job.third").length === 1);
  check("a process that it starts then is there too", groupOf(pidsOf("job.third")[0]).endsWith(`/${scope}`));
  process.kill(pidsOf("job.third")[0]);
  if (process.argv.includes("--stop")) {
    process.kill(job.pid);
    check("stopped, it ends as a job that was not moved", (await job.ended) === 143);
    await until("its processes are gone", 10, () => ours.every((p) => !existsSync(`/proc/${p}`)));
  } else {
    const [jobShare, appShare] = await shares("job lowered: job, other program", [ours, others]);
    check("the job gives way", jobShare < 20 && appShare > 60);
    writeFileSync(join(dir, "app.end"), "");
    await app.ended;
    const [alone] = await shares("job lowered, alone", [ours]);
    const idle = await idleShare();
    console.log(`${"".padEnd(46)} (left idle meanwhile, by all programs: ${idle}%)`);
    check("alone, it leaves nothing idle", idle < 5 || alone > 90);
    await until("the job gets its weight back", 90, () => status()[0].lowered.until);
    check("its weight is 100 again", readFileSync(`/sys/fs/cgroup${groupOf(pid)}/cpu.weight`, "utf8").trim() === "100");
    console.log(cli("status").trim());
    writeFileSync(join(dir, "job.end"), "");
    check("the job keeps its exit code and its output", (await job.ended) === 7 && job.output.includes("output of job"));
  }
  await until("its permit has ended", 10, () => status().length === 0);
} catch (err) {
  check(err.message, false);
} finally {
  // The daemon last: the client of the job would start another one.
  for (const child of children.reverse()) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* ended */
    }
    await child.ended;
  }
  for (const pid of [...pidsOf("job"), ...pidsOf("app"), ...pidsOf("job.third")]) {
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(spin)) process.kill(pid, "SIGKILL");
    } catch {
      /* ended */
    }
  }
  const units = () => execFileSync("systemctl", ["--user", "list-units", "--all", "--no-legend", `load-lock-check-${process.pid}-*`, scope ?? "none"], { encoding: "utf8" }).trim();
  await until("no unit is left", 10, () => units() === "").then(() => check("no unit is left", true), (err) => check(`${err.message}\n${units()}`, false));
  rmSync(dir, { recursive: true, force: true });
}
process.exitCode = failures.length ? 1 : 0;

/** Of the processors of the check, over 2 s. */
async function idleShare() {
  const read = () =>
    readFileSync("/proc/stat", "utf8")
      .split("\n")
      .filter((line) => cpus.split(",").some((cpu) => line.startsWith(`cpu${cpu} `)))
      .map((line) => line.split(" ").slice(1, 9).map(Number))
      .reduce(([idle, total], ticks) => [idle + ticks[3] + ticks[4], total + ticks.reduce((a, b) => a + b, 0)], [0, 0]);
  const from = read();
  await sleep(2);
  const to = read();
  return Math.round(((to[0] - from[0]) / (to[1] - from[1])) * 100);
}
