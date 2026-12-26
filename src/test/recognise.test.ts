/** Recognising a job by its project and its command, whatever its op key (#193). */
import { type CleanupScope, cliMainPath, type DaemonHandle, runCli, spawnSleep, startDaemon, tempDir, testEnv, tmpBase, trackChild, until } from "./testutil.js";
import { connectMcp, openCodeTools } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { projectOf } from "../shared/project.js";
import type { JobIdentity, OwnerEntrySnapshot, PendingResult, StatusResult } from "../shared/protocol.js";
import { type Command, jobOf, recogniseJob } from "../shared/recognise.js";
import { checkRpcParams, readJournalEntry } from "../shared/validate.js";
import { Machine } from "../core/state.js";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: testEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }), stdio: "pipe" });

/** A git repository with a commit, and `origin` as its remote. */
function repository(t: CleanupScope, origin?: string, name = "app"): string {
  const dir = join(realpathSync(tempDir("ll-job-", t)), name);
  mkdirSync(dir);
  git(dir, "init", "-q");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first");
  if (origin) git(dir, "remote", "add", "origin", origin);
  return dir;
}

function worktree(repo: string, name: string): string {
  const dir = join(repo, ".claude", "worktrees", name);
  git(repo, "worktree", "add", "-q", "-b", basename(dir).replace(/\W/g, "-"), dir);
  return dir;
}

const recognised = (command: Command, dir: string): JobIdentity => recogniseJob(command, dir) ?? assert.fail("nothing recognised");
const ids = ({ job, family, tool, project }: JobIdentity) => ({ project: project.id, tool: tool.id, family: family.id, job: job.id });

const programs: Record<string, string> = { "./gradlew": "gradle" };

/** The first level at which two commands meet. */
function common(a: Command, b: Command, dir: string, other = dir): string {
  const [left, right] = [ids(recognised(a, dir)), ids(recognised(b, other))];
  return (["job", "family", "tool", "project"] as const).find((level) => left[level] === right[level]) ?? "nothing";
}

test("AC-1: a command is one job in two worktrees and in a clone of a repository", (t) => {
  const repo = repository(t);
  const [one, two] = [worktree(repo, "agent-1"), worktree(repo, "agent-2")];
  const clone = join(tempDir("ll-job-", t), "clone");
  git(repo, "clone", "-q", repo, clone);
  const command = (dir: string) => `timeout 900 uv run pytest -q --rootdir=${dir} ${dir}/tests/test_a.py tests/test_b.py | tail -5`;
  const lists = (dir: string) => [`java -cp ${dir}/lib:${dir}/classes Main`, `tool --opt=${dir}/a,${dir}/b --paths=${dir}/a:/opt/x:${dir}`, `tool '${dir}/a;${dir}/b' ${dir}`, `gcc -I${dir}/include file://${dir}/a`, `grep -E '${dir}/a|${dir}/b&${dir}/c\\${dir}/d' x`, `(ls \`${dir}/x\` \${X:-${dir}/y})`, `(cd ${dir} && make)`, `(ls ${dir}; make -C ${dir}/x)`];
  for (const dir of [one, two, clone]) {
    for (const [i, list] of lists(dir).entries()) {
      assert.equal(common(list, lists(repo)[i], dir, repo), "job", list);
      assert.equal(common(list, lists(repo)[i], repo), "job", `${list}, from another checkout`);
    }
    assert.equal(common(`tool ${dir}/a:/opt/x`, "tool a:/opt/x", dir), "job");
    assert.equal(common(`tool ${dir}/../shared`, "tool shared", dir), "family", "a path that leaves the checkout");
    assert.equal(common(`tool ${dir}/../shared`, "tool ../shared", dir), "job");
    assert.equal(common(`tool ${dir}-2/a`, "tool a", dir), "family", "a directory whose name starts alike");
    assert.deepEqual(recognised(command(dir), dir), recognised(command(repo), repo));
    assert.deepEqual(ids(recognised(`cd ${dir} && ${command(dir)}`, repo)), ids(recognised(command(repo), repo)), "entered from another checkout");
    assert.deepEqual(ids(recognised(command(dir), repo)), ids(recognised(command(repo), repo)), "its paths given from another checkout");
  }
  mkdirSync(join(one, "tests", "deep"), { recursive: true });
  const link = join(tempDir("ll-job-", t), "link");
  symlinkSync(join(one, "tests"), link);
  assert.equal(common(`tool ${link}/x ${one}/y`, "tool x ../y", link), "job", "a directory reached by a link");
  git(two, "switch", "-q", "-c", "other-branch");
  assert.equal(common("npm test", "npm test", one, two), "job", "whatever the branch");
});

test("AC-1: the characters of the path of a checkout change nothing", (t) => {
  const repo = repository(t, undefined, "My, Projects (new): it's");
  const [one, two] = [worktree(repo, "a b c d e f g h i j k l m n, 1"), worktree(repo, "a b c d e f g h i j k l m n, 2")];
  const commands = (dir: string) => [`pytest --rootdir="${dir}" "${dir}/tests/unit"`, `"${dir}/scripts/run" x`, `ROOT="${dir}" cmake --build "${dir}/build dir"`, `(cd "${dir}/x" && make)`, `(cd "${dir}" && make)`, `x ${"$"}(y "${dir}")`, `java -cp "${dir}/lib:${dir}/classes" Main`, `tool --opt="${dir}/a,${dir}/b dir,${dir}"`, `tool "${dir}"`, `gcc "-I${dir}/include" "file://${dir}/a"`, `tool "${dir}/a|${dir}/b"`, `(cd ${dir.replace(/[ ,():']/g, "\\$&")} && make)`, `(ls ${"$"}{X:-${dir}/x})`];
  for (const [i, command] of commands(one).entries()) assert.equal(common(command, commands(two)[i], one, two), "job", command);
  assert.equal(common(commands(one)[0], "pytest --rootdir=. tests/unit", one), "job");
  for (const dir of [one, two]) mkdirSync(join(dir, "a", "b"), { recursive: true });
  assert.equal(common(`(cd "${one}/x" && make)`, "(cd \"../../x\" && make)", join(one, "a", "b")), "job");
  assert.doesNotMatch(JSON.stringify(recognised(commands(one)[1], one)), /Projects.*scripts/);
});

test("AC-2: wrappers, variables, filters and what goes beside the work leave the same job", (t) => {
  const dir = repository(t);
  const same = [
    "timeout 900 pytest -q -n 8",
    "timeout -k10 -sINT 15m pytest -q -n 8",
    "uv run -p3.12 pytest -q -n 8",
    "timeout -k 5 --signal=INT 15m pytest -q -n 8",
    "pytest -q -n 8 | tail -5",
    "pytest -q -n 8 2>&1 | tee /tmp/out.log | grep -E 'FAILED|passed'",
    "pytest -q -n 8 > out.txt 2>&1; echo \"exit=$?\"",
    "CI=1 TOKEN='a b' env -u X Y=$(date) nice -n 10 ionice -c3 pytest -q -n 8",
    "uv run --frozen --with pytest-xdist pytest -q -n 8",
    "uv run python -m pytest -q -n 8",
    ".venv/bin/pytest -q -n 8",
    "source .venv/bin/activate && set -o pipefail && pytest -q -n 8",
    "bash -lc 'timeout 5 pytest -q -n 8 | cat'",
    "bash -c 'pytest -q -n 8' | tail -5",
    "timeout 5 bash -c 'cd . && pytest -q -n 8 2>&1 | cat' 2>&1 | tee x | tail -5",
    "bash -euo pipefail -c 'pytest -q -n 8'",
    "bash -O extglob --norc -ce 'pytest -q -n 8'",
    "echo go | cat; bash -c 'bash -c \"pytest -q -n 8\" | cat' | cat",
    "load-lock run --permit prm_1 --reason 'some tests' -- pytest -q -n 8",
    "A=x/y; B=2 C=3; pytest -q -n 8",
    "A=x/y\ncd . && pytest -q -n 8",
    "pytest \\\n  -q \\\n  -n 8 # everything",
  ];
  for (const command of same) assert.equal(common(command, "pytest -q -n 8", dir), "job", command);
  assert.equal(common(["timeout", "900", "pytest", "-q", "-n", "8"], "pytest -q -n 8", dir), "job", "as an argv");
  assert.equal(common("npx -y vitest@1.2 run", "vitest run", dir), "job");
  assert.equal(common("bash scripts/ci.sh --fast", "./scripts/ci.sh --fast", dir), "job");
});

test("AC-3: the options and the number of files make jobs of one family, another subcommand makes another family", (t) => {
  const dir = repository(t);
  const files = "pytest tests/test_a.py tests/test_b.py tests/test_c.py::test_one";
  assert.equal(common("pytest", files, dir), "family");
  assert.equal(common(files, "pytest x.py y.py z.py:12", dir), "job", "files are counted, not named");
  assert.equal(common(files, "pytest x.py y.py", dir), "family");
  assert.equal(common("pytest -n 8", "pytest -n 4", dir), "family");
  assert.equal(common("pytest tests/unit", "pytest tests/integration", dir), "family", "a directory is a value");
  assert.equal(common("pytest ./tests/unit/", "pytest tests/unit", dir), "job");
  assert.equal(common("node --test dist/*.test.js", "node --test dist/a.test.js", dir), "family", "a pattern is a value");
  assert.equal(common("tsc -p tsconfig.json", "tsc -p tsconfig.test.json", dir), "family", "a configuration is a value");
  assert.equal(common("npm run build", "npm test", dir), "tool");
  assert.equal(common("npm run test.unit", "npm run build.prod", dir), "tool");
  assert.equal(common("make test.unit", "make build.prod", dir), "tool");
  assert.equal(recognised("npm test a.test.js src/b.test.js", dir).job.name, "npm test (2 files)");
  for (const run of ["gradle --no-daemon", "./gradlew --no-daemon --stacktrace", "pnpm -r", "make -k", "mvn -U -ntp", "mvn --batch-mode", "docker -D", "npm --silent"]) {
    const plain = programs[run.split(" ")[0]] ?? run.split(" ")[0];
    assert.equal(common(`${run} build`, `${plain} build`, dir), "family", run);
    assert.equal(common(`${run} build`, `${run} test`, dir), "tool", run);
  }
  assert.equal(recognised("make -C lib test", dir).job.name, "make -C … test", "what an option takes is no target");
  assert.equal(recognised("docker --context prod build", dir).family.name, "docker build");
  assert.equal(common("docker compose build", "docker compose up", dir), "tool");
  assert.equal(common("make -j$(nproc) test", "make test", dir), "family");
  assert.equal(common("node build.js", "node bench.js", dir), "project", "a script is what it runs");
  for (const [run, other] of [["bash -e", ".sh"], ["bash -euo pipefail", ".sh"], ["bash -x -o pipefail", ""], ["python3 -u", ".py"], ["perl -w", ".pl"], ["php -d a=b", ".php"], ["python -O", ".py"], ["python -d -W error", ".py"], ["ruby -d", ".rb"], ["ruby -I lib", ".rb"], ["perl -d", ".pl"], ["perl -I lib", ".pl"], ["bash -O extglob +O nullglob", ".sh"], ["sh -eu", ""], ["node -r ./a.js", ".js"], ["ts-node -P a.json", ".ts"], ["lua -l a", ".lua"], ["bash +x", ".sh"], ["bash -oe pipefail", ".sh"], ["bash --login", ""], ["ruby -Isource -rdate", ".rb"], ["perl -Mlocale", ".pl"], ["ruby3.2 -wI lib", ".rb"], ["python -uW error", ".py"], ["php8.3 --php-ini a.ini", ".php"], ["node --env-file-if-exists .env", ".js"], ["node --title x", ".js"], ["node --watch", ""], ["tsx watch", ".ts"], ["node inspect", ".js"], ["ts-node -C ttypescript", ".ts"], ["fish", ".fish"], ["node --import tsx", ".ts"], ["node --enable-source-maps", ".js"]]) {
    assert.equal(common(`${run} ./bench${other}`, `${run} ./build${other}`, dir), "project", run);
    assert.equal(recognised(`${run} ./bench${other}`, dir).tool.name, `bench${other}`, run);
  }
  assert.equal(common("./services/api/bin/test", "./services/web/bin/test", dir), "project");
  assert.equal(common("bin/test", `${dir}/bin/test`, dir), "job");
  for (const path of ["/usr/bin/pytest", "~/.local/bin/pytest", ".venv/bin/pytest", `${dir}/.venv/bin/pytest`, "../env/bin/pytest", "node_modules/.bin/pytest", "vendor/bin/pytest"]) assert.equal(common(path, "pytest", dir), "job", path);
  for (const run of ["node --unknown x", "python --unknown x", "lua -e x=1", "go run", "deno run -A", "bun run", "pwsh -File"]) assert.notEqual(common(`${run} bench.ts`, `${run} build.ts`, dir), "job", `${run}: what may be the script is no file among others`);
  assert.equal(common("python -W error manage.py test", "python -d manage.py migrate", dir), "tool");
  assert.equal(common("php artisan test", "php artisan migrate", dir), "tool");
  assert.equal(recognised("php artisan test", dir).family.name, "artisan test");
  assert.equal(common("python manage.py test a", "python manage.py test b", dir), "family");
  assert.equal(common("cargo build && cargo test", "cargo test", dir), "tool");
  assert.equal(common("cargo build", "npm test", dir), "project");
});

test("AC-3: a directory of the project has its own jobs, of the same tool", (t) => {
  const dir = repository(t);
  mkdirSync(join(dir, "packages", "a"), { recursive: true });
  assert.equal(common("npm test", "cd packages/a && npm test", dir), "tool");
  assert.equal(common("npm test", "cd packages/a && npm test", join(dir, "packages", "a"), dir), "job");
  assert.equal(recognised("cd packages/a; npm test", dir).directory, "packages/a");
  assert.equal(recognised("npm test", dir).directory, undefined);
});

test("AC-4: a command is another job in another project", (t) => {
  assert.equal(common("npm test", "npm test", repository(t), repository(t)), "nothing");
  assert.equal(common("npm test", "npm test", tempDir("ll-job-", t), tempDir("ll-job-", t)), "nothing", "without git, the directory");
  assert.equal(common("npm test", "npm test", repository(t, "https://example.com/a/app"), repository(t, "https://example.com/b/app")), "nothing");
});

test("the project is the repository of its remote, whatever the protocol, the user and the port", (t) => {
  const urls = ["https://example.com/Team/App.git", "https://user:s3cret@example.com/team/app/", "git@example.com:team/app.git", "ssh://git@example.com:2222/team/app"];
  const projects = urls.map((url) => projectOf(repository(t, url)));
  for (const { key, name } of projects) assert.deepEqual({ key, name }, { key: "remote:example.com/team/app", name: "app" });

  const upstream = repository(t);
  git(upstream, "remote", "add", "upstream", urls[0]);
  assert.equal(projectOf(upstream).key, projects[0].key, "the only remote");
  git(upstream, "remote", "add", "fork", "https://example.com/me/app");
  assert.match(projectOf(upstream).key, /^repository:/, "none of several is the one");
});

test("the project of a directory whose git files are odd is still told", { timeout: 20_000 }, (t) => {
  const plant = (content: (dir: string) => void) => {
    const dir = realpathSync(tempDir("ll-job-", t));
    content(dir);
    return projectOf(dir);
  };
  const withConfig = (write: (path: string) => void) => (dir: string) => {
    mkdirSync(join(dir, ".git"));
    write(join(dir, ".git", "config"));
  };
  const named = (key: RegExp, project: { key: string }) => assert.match(project.key, key);
  named(/^repository:/, plant((dir) => mkdirSync(join(dir, ".git"))));
  named(/^repository:/, plant((dir) => writeFileSync(join(dir, ".git"), "not a pointer")));
  named(/^repository:/, plant(withConfig((path) => symlinkSync("nowhere", path))));
  named(/^repository:/, plant(withConfig((path) => writeFileSync(path, "x".repeat(2 * 1024 * 1024)))));
  if (process.platform !== "win32") named(/^repository:/, plant(withConfig((path) => execFileSync("mkfifo", [path]))));
  named(/^repository:/, plant(withConfig((path) => writeFileSync(path, '[remote "origin"]\nurl = .\n'))));
  named(/^remote:h.test\/a\/b$/, plant(withConfig((path) => writeFileSync(path, '[core]\n url = no\n[Remote "origin"] url = "https://h.test/a/b" ; kept\n'))));

  for (const [value, key] of [["https://h.test/a=1/b", "remote:h.test/a=1/b"], ['"https://h.test/a/b"', "remote:h.test/a/b"], ["https://h.test/a/b # kept", "remote:h.test/a/b"], ["https://h.test/a/b?x=1", "remote:h.test/a/b"]]) {
    assert.equal(plant(withConfig((path) => writeFileSync(path, `[remote "origin"]\n\tURL = ${value}\n`))).key, key);
  }
  const blanks = " ".repeat(100_000);
  const short = " ".repeat(4_000);
  const many = (line: string) => Array.from({ length: 200 }, (_, i) => `[remote "r${i}"]\n${line}`);
  for (const lines of [[`url = a${blanks}b`], [`url${blanks}`], [`${blanks}url = x`], [`[${blanks}remote`], [`url = h.test:a${"/".repeat(100_000)}b`], many(`url = a${short}b`), many(`url = "a${short}`), many(`url = h.test:a${"/".repeat(4_000)}b`)]) {
    const start = performance.now();
    const planted = plant(withConfig((path) => writeFileSync(path, ['[remote "x"]', ...lines, '[remote "origin"]', "url = https://h.test/a/b"].join("\n"))));
    assert.equal(planted.key, "remote:h.test/a/b", "the whole file is read");
    assert.ok(performance.now() - start < 1_000, `read in a time that follows its size: ${lines[0].slice(0, 20)}`);
  }

  const [a, b] = [repository(t), repository(t)];
  git(a, "remote", "add", "origin", b);
  git(b, "remote", "add", "origin", a);
  assert.ok(projectOf(a).key, "two repositories that are the origin of each other");
});

test("nothing of a command or of its repository is run", (t) => {
  const dir = repository(t);
  const trace = join(dir, "ran");
  for (const [name, value] of [["core.fsmonitor", `touch ${trace}`], ["core.sshCommand", `touch ${trace}`], ["alias.config", `!touch ${trace}`]]) git(dir, "config", name, value);
  for (const command of [`touch ${trace}`, `echo $(touch ${trace})`, `pytest -k "$(touch ${trace})"`, `bash -c 'touch ${trace}'`, `for i in 1; do touch ${trace}; done`]) recognised(command, dir);
  assert.equal(existsSync(trace), false);
});

test("a command that cannot be parsed is taken as a whole", (t) => {
  const dir = repository(t);
  const [one, two] = [worktree(dir, "agent-1"), worktree(dir, "agent-2")];
  for (const command of ["for i in 1 2; do npm test; done", "(cd x && make)", "cat <<EOF\nx\nEOF", "echo 'open", "npm test &&", "bash -c 'if x; then y; fi'", "diff <(a) <(b)", "a;;b", "x $(y", `npm test ${"x ".repeat(40_000)}`]) {
    const whole = recognised(command, dir);
    assert.match(whole.job.name, /^shell command #[0-9a-f]{6}$/, command.slice(0, 40));
    assert.equal(whole.family.name, whole.job.name);
    assert.deepEqual(ids(recognised(command, dir)), ids(whole));
    assert.equal(common(command, `${command} `, dir), "job", "but for the blanks around it");
  }
  assert.equal(common("(make a)", "(make b)", dir), "tool");
  assert.equal(common(`(cd ${one} && make)`, `(cd ${two} && make)`, one, two), "job");
});

test("temporary paths do not count, but for the script that is run", (t) => {
  const dir = repository(t);
  assert.equal(common("pytest --basetemp=/tmp/a1", "pytest --basetemp=/var/tmp/b/2", dir), "job");
  assert.equal(common("pytest --basetemp=/tmp/a1", "pytest --basetemp=/opt/a1", dir), "family");
  assert.equal(common("bash /tmp/x1/check.sh", "bash /tmp/x2/check.sh", dir), "job");
  assert.equal(common("bash /tmp/x1/check.sh", "bash /tmp/x1/other.sh", dir), "project");
});

test("names show the tool, its options, its numbers and a count of files, and what was ignored is told", (t) => {
  const dir = repository(t);
  const { job, family, tool, ignored } = recognised("cd . && timeout 900 uv run pytest -q -n 8 -k 'a and b' tests/a.py b.py 2>&1 > out | tail -5", dir);
  assert.deepEqual([job.name, family.name, tool.name], ["pytest -q -n 8 -k … (2 files)", "pytest", "pytest"]);
  assert.deepEqual(ignored.sort(), ["2>&1", "> …", "cd …", "the names of 2 files", "timeout 900", "uv run", "| tail -5"].sort());
  assert.deepEqual(recognised("timeout 5 bash -c 'nice npm test | tail -3' 2>&1 | tail -5", dir).ignored, ["| tail -5", "2>&1", "| tail -3", "timeout 5", "nice"]);
  assert.deepEqual(recognised("bash -c 'if x' | tail -5", dir).ignored, []);
  assert.equal(recognised("npm run build && npm test", dir).family.name, "npm run build && npm test");
  assert.equal(recognised("npm test", dir).project.name, basename(dir));
  assert.deepEqual(recognised("A=1 env -u B C=2 npm test; export D=3", dir).ignored, ["export D=…", "A=…", "env -u …", "C=…"]);
  assert.deepEqual(recognised(`pytest --rootdir=${dir} --basetemp /tmp/x`, dir).ignored, ["the path of the checkout", "a temporary path"]);
});

test("no value that may be secret is in what is returned", (t) => {
  const dir = repository(t, "https://user:hunter2@example.com/a/app.git");
  const commands: Command[] = [
    "TOKEN=hunter2 npm test",
    "env TOKEN=hunter2 npm test",
    "TOKEN=a/hunter2; npm test",
    "TOKEN=a/hunter2",
    "npm test && TOKEN=a/hunter2 | cat",
    "export TOKEN=hunter2; npm test",
    "echo hunter2 | docker login -u x --password-stdin",
    "echo hunter2; npm test",
    "docker --password hunter2 login",
    "docker login hunter2",
    "mysql -phunter2 -u root",
    "tool --token=hunter2 -- hunter2",
    "tool --token --hunter2",
    "npx --token hunter2 vitest",
    "uv run --index-url https://a:hunter2@example.com/hunter2 pytest",
    "timeout --odd 5 hunter2 x",
    "timeout 5 python -c 'print(\"hunter2\")'",
    "node --api-key x/hunter2 server.js",
    "curl https://hunter2@example.com/x.zip -H 'Authorization: hunter2'",
    "pytest tests/hunter2.py --junitxml=/tmp/hunter2",
    "npm test > hunter2 | grep hunter2",
    "npm test | grep hunter2==",
    "echo hunter2==; npm test",
    "A=1 printf hunter2=x; npm test",
    "time -f hunter2== npm test",
    "npm test 2>/dev/null >hunter2",
    "load-lock run --permit hunter2 -- npm test",
    "for x in hunter2; do echo $x; done",
    "psql -Dkey=hunter2 $(cat hunter2)",
    "$(hunter2) x",
    "nice -n 5 make 'hunter2 x' TOKEN=hunter2",
    ...["bash -lc", "bash -ec", "sh -xc", "python -c", "python -uc", "perl -ne", "perl -pi -e", "ruby -e", "node -e", "node -pe", "node --eval", "php -r", "lua -e"].flatMap((run) => [`${run} 'x -d y https://h.test/hunter2' | tail -5`, ...(/sh /.test(run) ? [] : [`${run} y/hunter2 | wc`])]),
    "node --unknown x/hunter2 server.js",
    "bash -s x/hunter2",
    "bash -se y/hunter2",
    "php --run y/hunter2.sh",
    "python 'print(1) / a/hunter2'",
    ["tool", "hunter2", "--key", "hunter2"],
  ];
  for (const command of commands) assert.doesNotMatch(JSON.stringify(recognised(command, dir)), /hunter2/, String(command));
  assert.equal(recognised("tool --pin 1234 --pin=1234", dir).job.name, "tool --pin … --pin=…", "a number too, when its option says so");
});

test("what is returned is bounded, whatever the command", (t) => {
  const dir = repository(t);
  const start = performance.now();
  for (const word of ["a", "a.", ":1", "::", "/", "a/", "-", "1", ".a", "a=", "@", "~/", "/a ", "/.", "/ "]) recogniseJob(`tool ${word.repeat(Math.floor(60_000 / word.length))}`, dir);
  assert.ok(performance.now() - start < 2_000, "a long word takes no longer than others");
  const long = recognised(`${Array.from({ length: 60 }, (_, i) => `V${i}=1`).join(" ")} tool ${"--option-of-the-tool x".repeat(1_000)} ${Array.from({ length: 200 }, (_, i) => `--o${i}`).join(" ")}`, dir);
  assert.ok(JSON.stringify(long).length < 5_000);
  for (const odd of ["(", "$(", '"$(', "`", "\\\n", "a ", "env ", "bash -c ", "{", "-", "$((", "<", "''"]) recogniseJob(odd.repeat(Math.floor(60_000 / odd.length)), dir);
  assert.equal(recogniseJob("  \n", dir), undefined);
  assert.equal(recogniseJob([], dir), undefined);
  assert.equal(jobOf(undefined, dir), undefined);
});

/** What the owner of the request sees. */
const entryOf = async (d: DaemonHandle, agentId: string, opKey: string): Promise<OwnerEntrySnapshot> => {
  const c = d.client();
  const { offers, queue, held } = await c.request<PendingResult>("pending", { agentId });
  c.close();
  return [...offers, ...queue, ...held].find((e) => e.opKey === opKey) ?? assert.fail(`no request ${opKey}`);
};

test("AC-1, AC-5: a request has the job of its command, kept over a restart, without the command and for its owner only", async (t) => {
  const repo = repository(t);
  const d = await startDaemon(t);
  const acquire = async (opKey: string, cwd: string, ...more: string[]) =>
    (JSON.parse((await runCli(d, ["acquire", "--agent", "me", "--op-key", opKey, "--reason", "tests", "--cwd", cwd, ...more])).stdout) as { state: string; entry: OwnerEntrySnapshot }).entry;

  const command = "KEY=hunter2 timeout 900 pytest -k hunter2 | tail -5";
  const first = await acquire("tests", worktree(repo, "agent-1"), "--command", command);
  const second = await acquire("tests-2", worktree(repo, "agent-2"), "--command", command);
  assert.equal(first.job?.job.name, "pytest -k …");
  assert.deepEqual(second.job, first.job);
  const without = await acquire("tests-3", repo);
  assert.equal("job" in without, false);
  assert.deepEqual(Object.keys(without), Object.keys(second).filter((key) => key !== "job"));

  const c = d.client();
  const shown = JSON.stringify([await c.request("status"), await c.request("events"), await c.request("admin_list"), await c.request("stats")]);
  c.close();
  assert.doesNotMatch(shown, /hunter2|pytest/);
  await d.stop();
  for (const file of readdirSync(d.dir)) if (statSync(join(d.dir, file)).isFile()) assert.doesNotMatch(readFileSync(join(d.dir, file), "utf8"), /hunter2/, file);
  await d.respawn();
  for (const opKey of ["tests", "tests-2"]) assert.deepEqual((await entryOf(d, "me", opKey)).job, first.job);
});

test("the command that is started is the one that counts, on every surface", { skip: process.platform === "win32" && "POSIX process groups" }, async (t) => {
  const d = await startDaemon(t);
  const elsewhere = repository(t);
  const mcp = await connectMcp(t, d);
  const surfaces: Record<string, (name: string, input: Record<string, unknown>) => Promise<any>> = {
    mcp: async (name, input) => JSON.parse(((await mcp.callTool({ name, arguments: input })).content as { text: string }[])[0].text),
    opencode: await openCodeTools(t, d),
  };
  for (const [agent_id, call] of Object.entries(surfaces)) {
    const start = async (op_key: string, command?: string) => {
      const { permit_token, entry } = await call("acquire", { agent_id, op_key, reason: "test", command });
      assert.equal(entry.job?.job.name, command && "npm test", agent_id);
      return permit_token as string;
    };
    const job = await call("run_with_permit", { permit_token: await start("run", "npm test"), command: "sleep 30" });
    assert.equal((await entryOf(d, agent_id, "run")).job?.job.name, "sleep 30", agent_id);
    await call("job_stop", { job_id: job.job_id });
    await until("the permit is free", async () => (await call("status", {})).pools[0].used === 0);

    for (const [op_key, command, name] of [["attach", `cd ${elsewhere} && make -j4`, "make -j4"], ["attach-2", undefined, "npm test"]] as const) {
      const child = spawnSleep(30, t);
      await call("attach_pid", { permit_token: await start(op_key, "npm test"), pid: child.pid, command });
      assert.equal((await entryOf(d, agent_id, op_key)).job?.job.name, name, agent_id);
      if (command) assert.deepEqual((await entryOf(d, agent_id, op_key)).job?.project, recognised("make", elsewhere).project, "of the directory it enters");
      child.kill();
      await until("the permit is free", async () => (await call("status", {})).pools[0].used === 0);
    }
  }

  const run = trackChild(spawn(process.execPath, [cliMainPath, "run", "--agent", "cli", "--op-key", "run", "--", "sleep", "30"], { env: d.env, stdio: "ignore" }), t, "SIGTERM");
  const c = d.client();
  await until("the command runs", async () => (await c.request<StatusResult>("status")).pools[0].holders[0]?.phase === "running_tracked");
  assert.equal((await entryOf(d, "cli", "run")).job?.job.name, "sleep 30");
  run.kill();
});

test("a job that is not one is refused, or left out of a journal that holds one", () => {
  const job = recogniseJob("npm test", tmpBase())!;
  for (const bad of ["npm test", {}, { ...job, ignored: "x" }, { ...job, job: { name: "x" } }, { ...job, directory: 1 }]) {
    assert.throws(() => checkRpcParams("acquire", { agentId: "a", opKey: "k", reason: "r", job: bad }), /acquire: job must be a recognised job/);
    const entry = { requestId: "r", pool: "heavy", agentId: "a", opKey: "k", reason: "r", weight: 1, permitToken: "p", claimedAt: 1, job: bad };
    assert.equal(readJournalEntry(entry)?.job, undefined);
    assert.equal(readJournalEntry({ ...entry, job })?.requestId, "r");
  }
  const m = new Machine();
  const long = "x".repeat(10_000);
  const { entry } = m.acquire({ agentId: "a", opKey: "k", reason: "r", job: { ...job, job: { id: long, name: long }, ignored: Array(1_000).fill(long), later: long } as JobIdentity });
  assert.ok(JSON.stringify(entry).length < 10_000);
  assert.equal(m.acquire({ agentId: "a", opKey: "k", reason: "r" }).entry?.job, entry?.job, "asked again without a command");
  assert.equal(m.acquire({ agentId: "a", opKey: "k", reason: "r", job }).entry?.job?.job.name, "npm test", "asked again with another one");
});

test("two commands that differ behind ~/ in quotes are two jobs, with the home inside a checkout (#198)", (t) => {
  const home = process.env.HOME!;
  const outer = repository(t);
  const nested = join(outer, "home", "me");
  mkdirSync(join(nested, "sub"), { recursive: true });
  t.after(() => void (process.env.HOME = home));
  process.env.HOME = nested;
  for (const [a, b] of [["tool '~/a'", "tool '~/b'"], ["tool --out='~/a/x'", "tool --out='~/b/x'"], ["tool '~/a;~/c'", "tool '~/b;~/c'"]]) {
    for (const dir of [outer, nested]) assert.notEqual(common(a, b, dir), "job", `${a}, in ${dir}`);
  }
  assert.equal(common("tool '~/sub'", `tool '${nested}/sub'`, outer), "job");
});

test("the variant of a job is told by its files and its variables, without its secrets nor the path of the checkout", (t) => {
  const repo = repository(t);
  const tree = worktree(repo, "agent-1");
  const variant = (command: string, dir = repo) => recognised(command, dir).variant;
  assert.equal(variant("npm test"), undefined);
  assert.equal(common("pytest a.py", "pytest b.py", repo), "job");
  assert.notEqual(variant("pytest a.py"), variant("pytest b.py"));
  assert.notEqual(variant("MODE=full make"), variant("MODE=quick make"));
  assert.notEqual(variant("export MODE=full && make"), variant("export MODE=quick && make"));
  assert.equal(variant("pytest a.py b.py"), variant("timeout 60 pytest ./b.py a.py | tail -3"));
  assert.equal(variant(`pytest ${tree}/a.py`, tree), variant(`pytest ${repo}/a.py`));
  assert.equal(variant("API_TOKEN=x make"), undefined);
});
