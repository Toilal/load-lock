# AGENTS.md

`@aron98/load-lock` — machine-wide counting semaphore coordinating heavy work
across parallel coding agents. Single TypeScript ESM package, no monorepo.
Node >= 20 required. `npm ci` prints `EBADENGINE` warnings for
devDependencies that declare a newer Node (`@opentui/core`, and on older Nodes
packages of the `@opencode/plugin` tree): expected, they never reach users.
`@types/node` stays on the lowest supported major.

## Commands

```sh
npm run build        # tsc -p tsconfig.json  (compiles src/ -> dist/)
npm test             # removes dist/test, builds, then node --test dist/test/*.test.js
npm run typecheck    # tsc --noEmit
python3 -m unittest discover -s src/test/hermes   # Hermes handlers against a fake CLI
```

There is no lint or formatter config — don't add one unasked.

**Tests run compiled output.** Tests are TypeScript compiled to `dist/`, so
rebuild (`npm run build`) after editing source before re-running tests.

Single test file / single test:

```sh
npm run build && node --test dist/test/daemon.test.js
node --test --test-name-pattern "offer" dist/test/core.test.js
```

## Testing quirks

- Tests are integration-heavy: they spawn real daemons as child processes in
  temp state dirs (under `$(tmpdir)/opencode/`, `/tmp/opencode/` on macOS, whose
  own is too long for a socket path), use real processes/ptys, and
  cover restarts, races, expiry, PID-reuse. The full suite is genuinely
  heavy — acquire a load-lock permit before running it (yes, this repo is
  its own first customer).
- Import `src/test/testutil.ts` first in a test file: it cuts `process.env`
  down to an allow-list and gives the process a home of its own, so the state
  dir `~/.local/state/load-lock` and the harness configs of the user are out of
  reach. Child processes get `testEnv()`, `homeEnv()` or a daemon's `env`, never
  a copy of the ambient environment.
- Create directories with `tempDir(prefix, t)`, daemons with `startDaemon(t)`,
  other processes with `trackChild(child, t)`: they are gone when the test ends,
  pass or fail. Never signal a pid the test did not start; `deadPids()` gives
  ids of exited processes.
- Test daemons sweep every 250 ms (`LOAD_LOCK_SWEEP_MS`), 5 s in production.
- Test daemons lower no job (`LOAD_LOCK_LOWER_PRIORITY=off` in `testEnv()`): a test that wants one gives it
  a planted systemd and a planted shortage (`src/test/lowering-worker.ts`). `scripts/check-lowering.mjs`
  checks the real systemd, by hand.
- `npm test` bounds the tests to 120 s with `--test-timeout`, which needs Node
  20.11 or later: each test on Node 24, each test file on Node 20 and 22.
- `src/test/testutil.ts` is a helper, not a test file (excluded by the
  `*.test.js` pattern); path constants there resolve binaries from `dist/`,
  not `src/`.

## Layout & architecture

- `src/core/` — daemon (`daemon-main.ts` entry, `daemon.ts` loop), state
  machine (`state.ts`), what is learnt of the jobs (`learnt.ts`), what the
  auto mode grants (`budget.ts`, with `machine-watch.ts`),
  journal/persistence (`persist.ts`), machine
  inspection (`sysinfo.ts`), CPU and memory of the jobs (`footprint*.ts`, in a
  worker thread, with a reader per system in `process-readers.ts`). The daemon is a long-lived process,
  auto-spawned by clients on first use, communicating over a Unix socket.
- `src/shared/` — `protocol.ts` (wire types; its `RpcMethods` map types the
  checks and the handlers of the daemon), `validate.ts` (daemon-side
  checks of RPC params, dependency-free) and `client.ts` (client + daemon
  spawn logic). All adapters and the CLI talk through this; protocol changes
  ripple everywhere. `run-job.ts` is the one lifecycle of a command under a
  permit, behind `run_with_permit` and `load-lock run`. `heavy-commands.ts` is
  the one reader of the `.load-lock.json` of a repository, which is not trusted.
  `recognise.ts` tells the job of a command, with `project.ts` (its repository),
  `shell-words.ts` (its words) and `command-tools.ts` (the tools it knows);
  `command-parts.ts` takes a whole command line apart, for `command-check.ts`, which tells whether it
  is heavy work without a permit before it starts.
- `src/tools/` — `table.ts`, the one definition of the agent tools (names,
  parameters, handlers), registered by the MCP server and the OpenCode plugin;
  `plugins/hermes/schemas.py` is its Python copy, compared by
  `src/test/hermes-plugin.test.ts`.
- `src/mcp/` — universal MCP stdio server (`main.ts` entry) for harnesses
  without a native adapter.
- `src/adapters/opencode/` — native OpenCode plugin (`plugin.ts`) and TUI
  dashboard panel (`tui.tsx`). Note: `package.json`'s root export (`.`)
  points at the plugin, not a library index.
- `src/cli/` — `main.ts` (entry: runs every command, `run` and `wait` included),
  `args.ts` (every command with its flags: parsing, refusals, help),
  `harnesses/` (one descriptor per harness: its files, what install writes,
  how our entries are recognised; read by `install.ts`, `setup.ts`,
  `doctor.ts`), `claude-hooks.ts` and `md-section.ts` (what they write in),
  `hook.ts` (harness hook handlers), `service.ts` (start, stop and restart of
  the daemon), `update.ts` (`load-lock update`), `copies.ts` (the copies of
  load-lock on the machine), `top.ts`.
- `src/policy/text.ts` — the policy text injected into agent contexts and
  written by the installers; keep it in sync with actual tool semantics. The
  skills, `docs/AGENT_GUIDE.md` and the Hermes brief hold copies of its shared
  rules, compared by `src/test/policy.test.ts`: change them together.
- `src/dashboard/` — feed/frame/view model shared by the TUI panel and
  `load-lock top`.
- `plugins/claude-code/` — Claude Code plugin `load-lock-plugin` (manifest,
  `hooks/hooks.json`, committed dependency-free launcher
  `scripts/load-lock.mjs`; no build, no `dist/`), listed by the root
  `.claude-plugin/marketplace.json`. Keep it to ACE's plugin layout (no
  `package.json`, no `SKILL.md`; see `src/test/plugin.test.ts`).
- `plugins/hermes/` — native Hermes Agent plugin, in Python without
  dependencies: its tools shell out to the CLI. `runtime.py` and the launcher
  above hold copies of the version order, the state dir and the lookup of a
  copy: `src/test/parity-cases.json` holds them to `src/shared/`.
- `ace/` — the MCP and OpenCode artifacts that ACE lists, pointers to the
  published package.
- `docker/` — live verification of the harnesses in containers, run by hand
  (`run-*.sh` on the host, `verify-*.sh` inside), and `scripts/`, the pin check,
  the shrinkwrap and the check of the lowering on a real systemd.
- `src/test/`, `demo/` (3-worktree repro script), `skills/load-lock/SKILL.md`
  (packaged skill), `docs/` (ARCHITECTURE / OPERATIONS / COMPATIBILITY /
  AGENT_GUIDE / ADAPTERS — authoritative for design decisions).

## Conventions

- ESM with NodeNext resolution: relative imports in TS source need explicit
  `.js` extensions.
- TSX only in the OpenCode TUI adapter (`jsxImportSource: @opentui/solid`);
  the opentui/solid-js deps are optional peers — never import them from
  core/shared/cli code.
- `@opencode/plugin` is a devDependency: import its types only (`import type`),
  since it is not installed with load-lock.
- Installers for every harness must be merge-only/non-destructive and
  reversible by uninstall; contract-test them via temp-HOME round-trips
  (see `src/test/install.test.ts`).

## CI & release

- CI (`.github/workflows/ci.yml`): Node 20 + 24 matrix; `npm ci` → build →
  `node --test`; the same on macOS (`test-macos`), the Python tests of the
  Hermes plugin, an install-from-tarball smoke job and a `pins` job. The
  `coverage` job ends its log with a coverage report, and never fails.
- Version pins: `scripts/check-pins.mjs` (plain JS, declared `PINNED` list)
  checks every pinned `@aron98/load-lock@<version>` against `package.json`;
  the release commit runs `npm run check-pins -- --write`. See "Releasing"
  in `docs/OPERATIONS.md`.
- Publishing (`publish.yml`) is triggered by a GitHub Release, uses npm
  Trusted Publishing (OIDC, no tokens), requires Node 24. Its `verify` job tests
  and packs, `publish` only publishes that tarball. Read its comments before
  touching the release flow.
- Actions are pinned by commit with a `# vX.Y.Z` comment (`src/test/workflows.test.ts`).

## Decisions

Decisions taken on this repository's issues are in `.pacenotes/decisions/`, one file each: read those about what you change, and ask before going against one. <!-- pacenotes:decisions -->
