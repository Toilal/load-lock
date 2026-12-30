# Operating load-lock

## Install

Requirements: Node 20+, Linux (macOS works with the limitations noted below;
Windows has a named-pipe transport adapter — implemented and unit-tested on
Linux via platform injection, not yet verified on a Windows machine; see the
Windows section at the bottom).

### The install ladder

load-lock can be installed at several levels ("rungs"). Each rung works on
its own, and a higher rung only adds capability. Installing more than one,
in any order, is safe: there is still one daemon and one budget, one
identity per session, and duplicate hooks are dropped by the daemon (see
[ARCHITECTURE.md](ARCHITECTURE.md#three-layers-daemon-runtime-copies-harness-wiring)).

| Rung | What you install | Runtime it runs | What the agent gets |
| --- | --- | --- | --- |
| 0 | **Skill only** (`skills/load-lock/SKILL.md`) | the load-lock MCP tools if listed, else `load-lock` on PATH, else `npx -y @aron98/load-lock@<version>` (pinned in the skill) | the full permit lifecycle through the CLI (`run`, `wait`, `acquire` / `claim` / `release`, `cancel`); the first call starts the daemon. No idle wakeup, no policy injection, nothing after compaction |
| 1 | **MCP server** (`npx -y @aron98/load-lock@<version> mcp`) | the pinned npx copy | the tools; your offers in every load-lock tool result; `wait_for_turn` / `wait_for_completion` bounded sleeps; the policy in the MCP `instructions` where the harness shows them; the `agent_guide` tool |
| 2 | **Harness plugin**: Claude Code `load-lock-plugin`, OpenCode npm plugin `@aron98/load-lock` | Claude Code: the plugin launcher (PATH CLI if new enough, else a known copy, else pinned npx); OpenCode: the copy `load-lock install --harness opencode` ran from (its path), or OpenCode's cache copy for a package-name entry | everything the harness supports: tools, policy at session start that survives compaction, offer wakeups at turn ends and while idle |
| — | **`npm i -g` + `load-lock install --harness <h>`** | the global CLI | the same wiring as loose config files. The only route for harnesses without a plugin, and the escape hatch where plugins aren't allowed |

Each rung points at the next one once: the skill, the MCP `instructions`
and the session-start brief end with a one-line pointer to
[`load-lock setup`](#load-lock-setup-what-is-installed-where), which lists
what is installed where and converges it. The rung each harness can reach
is in [COMPATIBILITY.md](COMPATIBILITY.md#rung-per-harness).

How to install each rung:

- **Skill (0).** Through ACE (the `load-lock` skill artifact, see
  [Installing via ACE](#installing-via-ace)), or copy `skills/load-lock/`
  (shipped in the npm package and the repo) into your harness's skills
  directory. `load-lock install --harness claude-code` also copies it to
  `~/.claude/skills/load-lock/`.
- **MCP server (1).** Through ACE (the `ace/mcp` artifact), or register a
  stdio server named `load-lock` with command `npx` and args
  `["-y", "@aron98/load-lock@<version>", "mcp"]`, exactly what
  `ace/mcp/mcp.json` declares. `load-lock mcp` is the same server as the
  `load-lock-mcp` binary. With a global install,
  `load-lock install --harness generic` prints a snippet that runs that
  copy instead of npx.
- **Plugin (2).** Claude Code: see [Claude Code plugin](#claude-code-plugin).
  OpenCode: let `load-lock install --harness opencode` register it (the
  installing copy by path, see below), or add `@aron98/load-lock@<version>`
  (an exact pin; OpenCode downloads it once) or the bare
  `@aron98/load-lock` (OpenCode downloads latest and refreshes it) to the
  `plugins` array of `~/.config/opencode/opencode.json` (under
  `$XDG_CONFIG_HOME` when it is set) yourself.
- **Loose wiring.** The installers below.

### `npm i -g` + `load-lock install`

```sh
npm install -g @aron98/load-lock    # or: npm install -g ./aron98-load-lock-<ver>.tgz
load-lock install --harness opencode
load-lock install --harness claude-code
load-lock install --harness codex
load-lock install --harness gemini-cli
load-lock install --harness copilot-cli
load-lock install --harness cline
load-lock install --harness roo-code
load-lock install --harness goose
load-lock install --harness cursor --project /path/to/repo
# prints MCP snippets for other harnesses
load-lock install --harness generic
```

What each installer does (all merges are non-destructive; uninstall removes
exactly the entries an install wrote, from this copy of load-lock or another):

An entry is load-lock's when it has the shape an installer writes, whatever copy
it points at: `mcpServers.load-lock` running an absolute node path on one
absolute `…/dist/mcp/main.js`, a hook running `…/dist/cli/main.js hook
<harness> <event>`. An MCP server you registered yourself (`npx … mcp`,
say) is not, under any name: `uninstall` leaves it and says so. Running
`install` again, from the same copy or a newer or moved one, replaces our
entries, the policy section and the Codex table in place; the text around them
is untouched.

Every file is written through a temp file and a rename, beside the real
file when the path is a symlink: the link and the file's mode are kept.
A config that cannot be read, is not valid JSON (comments and trailing commas
included), is not a JSON object, or holds something else where our entries go
(an array as `mcpServers`, say) is never rewritten: `install` stops before
writing anything, names the file and the error, prints the entry to add by
hand, and exits 65. It does the same, without the entry for an instructions or
rule file, when a file it has to change is read-only or cannot be replaced (a
file mounted on its own, a directory it cannot write). `uninstall` leaves such a file, removes the rest, reports
it and exits 65, but for a `~/.claude.json` that is not valid JSON and names no
load-lock entry: it says so, and exits 0. An absent or empty file counts as an empty config. A file
left with nothing but our entries is deleted by `uninstall`, then its directory
when that is empty, up to the harness's own one (`~/.gemini`,
`~/.config/goose`) and never above it: an empty `~/.config` stays, and so do a
`CODEX_HOME` you set and the global Roo/Zoo settings files. A symlink stays
too: our entries are removed from the file it points to.

The policy section in an instructions file (`CLAUDE.md`, `AGENTS.md`,
`GEMINI.md`, `copilot-instructions.md`, `.goosehints`) sits between
`<!-- load-lock:begin -->` and `<!-- load-lock:end -->`, each alone on its
line; removal cuts that span only. If the end marker is missing, `install` and
`uninstall` leave the file untouched and say so: remove the section by hand.

Hook-bearing installers (claude-code, codex, cursor) recognize the hooks of any
copy by their command, `<node> <…/dist/cli/main.js> hook <harness> <event>`,
its two paths quoted for the shell (single quotes; on Windows double quotes,
but a node path without spaces or shell characters is bare, with forward
slashes, so that PowerShell and Git Bash both run it; PowerShell does not run a
quoted one: with node under `C:\Program Files`, hooks need Git Bash or `cmd`)
or as load-lock 1.7.4 and before wrote them. So re-running an installer never duplicates a
hook, and uninstall removes ours only, leaving a hook you added beside them. One
of ours whose command you edited is yours: it is kept and reported, and
`install` adds its own beside it. This is contract-tested via temp-HOME round-trips in
`src/test/install.test.ts` and `src/test/ownership.test.ts`; not live-verified
inside the real CLIs.

Hooks and MCP entries run the CLI with an absolute node path. The
installer writes a `node` symlink from `PATH` (or `/opt/homebrew/bin`,
`/usr/local/bin`) when it resolves to the running binary, so the entries
survive `brew upgrade node`; only without one (nvm's versioned dirs,
Windows) does it write the running binary's own path. After switching
to a node that path no longer exists for, re-run `load-lock install`.

- **opencode** — adds one entry to the `plugins` array of
  `~/.config/opencode/opencode.json`, tied to the copy that runs `install`
  (#110), and removes the legacy plugin stub
  `~/.config/opencode/plugins/load-lock/` if an older install left one.
  With `XDG_CONFIG_HOME` set, as OpenCode does, it uses
  `$XDG_CONFIG_HOME/opencode/` instead, and removes our entry from
  `~/.config/opencode/opencode.json`, which OpenCode does not read then;
  `setup` reports one found there, and `uninstall` removes both.
  `--pin` picks the entry:
  - `--pin path` (the default): the installing copy's absolute package
    root, e.g. `/usr/local/lib/node_modules/@aron98/load-lock`. OpenCode
    2.x treats an absolute `plugins` entry as a *local* plugin and loads
    it in place through the package's `exports`, so nothing is downloaded
    and the plugin always matches the CLI. After
    `npm i -g @aron98/load-lock@latest` or `load-lock update` (which
    replace that directory) restart OpenCode to load the new code. Inside
    an omac sandbox this needs only the read grant
    `install --harness omac` adds for a global install, no registry access.
  - `--pin version`: `@aron98/load-lock@<this copy's version>`. OpenCode
    downloads it once into `<cache>/opencode/npm/@aron98/load-lock@<v>/`
    (`<cache>` is `$XDG_CACHE_HOME`, else `~/.cache`, on macOS too)
    (with the shipped `npm-shrinkwrap.json` honoured, see
    [Releasing](#releasing-maintainers)) and never refreshes an exact version
    (`opencode plugin check` reports it current). The default when the
    installing copy sits in the npx or OpenCode cache, which may be pruned.
  - `--pin none`: the bare `@aron98/load-lock`, the pre-1.7.3 behaviour:
    OpenCode installs latest and refreshes it on its own schedule, so the
    plugin can drift from the CLI (#34, #38).

  Why the path is the default for `npm i -g` users: they already upgrade
  the CLI with `npm i -g` / `load-lock update`, and the path entry makes
  the OpenCode plugin follow that same upgrade (as the Claude Code and
  Codex wiring does: those run the installing copy by absolute path) rather
  than a second copy OpenCode updates on its own. Who wants OpenCode to
  track latest by itself picks `--pin none`. Re-running `install` replaces
  any entry in a shape it writes (path to a load-lock package, exact pin,
  bare name, legacy stub), so switching `--pin` never duplicates the
  plugin; ranges and tags you wrote (`@aron98/load-lock@^1`) are left alone,
  and `setup` reports the duplicate. `uninstall` removes every shape
  `install` writes, including a path to a copy that no longer exists.
  `doctor` lists the entries (`opencodePlugins` with `--json`) and warns when one points
  at a missing copy or loads a version other than the CLI's; `setup`
  counts them as the installer's and converges a stale path entry.
  Verified live on OpenCode 2.3.2 (throwaway HOME): a path entry shows up
  in `opencode plugin list` as `load-lock local <path>`, an exact pin as
  `load-lock 1.7.2 @aron98/load-lock@1.7.2`. OpenCode 1.x used the
  `plugin` key and was not checked.
- **claude-code** — adds `mcpServers.load-lock` to `~/.claude.json`; hooks
  (`SessionStart`, `PreToolUse`, `Stop`, `SessionEnd`, and the async `await-offer` on the first
  two and on `PostToolUse`, where `tell-queued` also shows the user a request that is queued) to `~/.claude/settings.json`;
  a marked section to `~/.claude/CLAUDE.md`; copies the skill to
  `~/.claude/skills/load-lock/`. A skill dir it didn't write (an ACE
  install with an `.ace.json` stamp, or a symlink) is left alone by both
  `install` and `uninstall`, which say so (#89). With the
  [Claude Code plugin](#claude-code-plugin) enabled in
  `~/.claude/settings.json` (`enabledPlugins["load-lock-plugin@…"]: true`),
  `install` instead removes the loose MCP server, hooks and `CLAUDE.md`
  section, reporting each step, and only installs the skill (the plugin
  ships none); `--legacy` installs the loose wiring anyway. `uninstall`
  removes loose entries only and names the `/plugin uninstall …` command
  for the plugin (#62).
- **codex** — writes `~/.codex/hooks.json` (`SessionStart`, `SubagentStart`,
  `PreToolUse`, `Stop`), adds `[mcp_servers.load-lock]` under a comment naming load-lock to
  `~/.codex/config.toml` (a server of that name you wrote is kept as it is, in
  any TOML spelling; `uninstall` removes our table with what was added under it),
  adds a marked section to `~/.codex/AGENTS.md`. A `config.toml` where a
  bracket is never closed above our table is refused, exit 65. **Then run `/hooks`
  inside Codex to trust the hooks**, again after an update that adds or changes one:
  Codex runs no hook that is not trusted.
- **gemini-cli** — writes `mcpServers.load-lock` (stdio: `node` + absolute
  path to `dist/mcp/main.js`) into `~/.gemini/settings.json`, adds a marked
  section to `~/.gemini/GEMINI.md`. MCP-fallback tier: Gemini CLI has no
  hooks and no async push, so there is no idle wakeup — offers surface at
  tool boundaries.
- **copilot-cli** — merges `mcpServers.load-lock` (`type: local`) into
  `~/.copilot/mcp-config.json` (verify with `copilot mcp list`) and adds a
  marked section to `~/.copilot/copilot-instructions.md`. MCP-fallback
  tier: hooks are reported in ecosystem content but not verified in
  official docs, so none are installed — no idle wakeup is claimed; offers
  surface at tool boundaries.
- **cline** — merges `mcpServers.load-lock` into
  `~/.cline/data/settings/cline_mcp_settings.json` (or the path in
  `CLINE_MCP_SETTINGS_PATH`) and writes a dedicated
  `~/.cline/rules/load-lock.md`. MCP-fallback tier: no hooks, no async
  push — no idle wakeup.
- **roo-code** — merges `mcpServers.load-lock` into `<project>/.roo/mcp.json`
  (the CLI's cwd unless `--project` is passed) and into every **existing**
  global `mcp_settings.json` (VS Code globalStorage; existing files only —
  never created), plus a dedicated `~/.roo/rules/load-lock.md`. MCP-fallback
  tier: no hooks, no async push — no idle wakeup.
- **goose** — merges an `extensions.load-lock` stdio block (marker-tagged
  block-mapping YAML) into
  `~/.config/goose/config.yaml` (XDG_CONFIG_HOME respected) and adds a
  marked section to `~/.config/goose/.goosehints`. The block sits between
  `# load-lock:begin …` and `# load-lock:end`; when one of the two is missing,
  or something else sits between them, `install`, `uninstall` and
  `setup --yes` leave `config.yaml` untouched, name the line and exit 65:
  restore the block, or remove it by hand. When both are gone, as after a tool
  that writes the YAML again, the entry is recognised by its command: `cmd` an
  absolute node path, `args` one absolute `…/dist/mcp/main.js`, whatever the
  order of the keys. One that is not read with certainty (flow style, anchors,
  values over several lines) is kept and reported. `config.yaml` is edited by
  lines, its comments and line ends kept. `install` leaves it untouched, names
  the line and exits 65 when it cannot edit it with certainty: an `extensions`
  value in flow style, a `load-lock` extension of yours in flow style, quoted or
  under an anchor, several documents, a top level that is not made of plain
  `key:` lines. `setup` lists the same cases as findings. MCP-fallback tier: no
  hooks, no async push — no idle wakeup.
- **cursor** — project-level (pass `--project`, defaults to cwd): merges
  `mcpServers.load-lock` into `<project>/.cursor/mcp.json`, merges a flat
  hooks-v1 stop entry into `<project>/.cursor/hooks.json` (`version` added
  only if absent; user entries preserved), writes a dedicated Always-apply
  rule `<project>/.cursor/rules/load-lock.mdc`. Hooks tier: the stop hook
  returns `{"followup_message":...}` so Cursor continues the session when an
  offer arrives. Contract-tested against the documented hooks JSON
  (https://cursor.com/docs/hooks); not live-verified.
- **generic** — prints MCP stdio config snippets (harnesses without a
  dedicated installer) plus a suggested
  instructions-file section.

`load-lock uninstall --harness <harness>` reverses any of these but `generic`,
which writes nothing.

A missing or unknown harness name, or a bad `--pin`, exits 64 with the valid
values and writes nothing. Hermes is refused too: its plugin is
installed as [its README](../plugins/hermes/README.md) says.

With `--json`, `install` and `uninstall` print one document,
`{"harness", "action", "steps"}`: `steps` lists what was done and what is left
for you to do. What is left because a file could not be edited goes to stderr
too. A refusal prints its message on stderr
and nothing on stdout.

### `load-lock setup`: what is installed where

`load-lock setup [--project <dir>] [--json]` lists every load-lock
integration it finds, for every harness `install` supports (the project
defaults to the cwd). It is **read-only**: it never writes a file.

For each harness it reports:

- **what** it found: plugins (Claude Code `enabledPlugins` entries named
  `load-lock-plugin@…`, OpenCode `plugin` / `plugins` entries), MCP
  registrations (user and project scope, including ACE's `.mcp.json`
  `servers` patch), loose hooks, policy sections / rule files, skill
  copies, and omac sandbox grants;
- **who** wrote each entry: `installer` (the exact shape `load-lock
  install` writes), `harness` (the harness's own plugin state), `ace`
  (an `.ace.json` stamp sits next to it), or `other` (manual, npx, …);
- **which copy** an entry runs, and whether that copy is gone (stale);
- the **rung**: `plugin`, `loose` (`load-lock install` wiring), `MCP only`,
  `skill only`, or `not installed`;
- **findings**: loose hooks next to an active plugin, the MCP server
  registered more than once (a Claude Code plugin's bundled server counts),
  hooks from more than one copy, duplicate hook entries, several skill
  copies, stale entries, disabled plugins, an omac profile that grants the
  whole state dir or not the running copy, a config file `install` would
  refuse to rewrite.

It ends with the runtime copies: those on disk (as in `doctor`), the copy
the daemon runs (`daemon.json`), and the copies the daemon has seen.

An ACE-installed Claude plugin (unzipped into `.claude/skills/<name>/`) is
listed but not counted as an active plugin. Claude Code 2.1.332 does load
it from there (#104, see [Installing via ACE](#installing-via-ace)), but
`setup` has not been changed to count it yet.

#### Converging: `load-lock setup --yes`

After the inventory, `setup` prints a **plan** that brings every harness
that already has some load-lock wiring to the recommended layout: the
highest rung available, exactly one of each. Without `--yes` it is a dry
run. `--yes` applies it and marks each step `applied`, `FAILED` or `left to
you` (`--json` adds `plan`, `applied` and `failed`).
Harnesses with nothing installed are left alone; the plan names them once.

With the Claude Code plugin enabled, a `~/.claude.json` that is not valid JSON
and names no load-lock entry stops neither `install` nor `setup --yes`: it is
left as it is, and the rest of the loose wiring is moved out.

A harness whose config `install` refuses (see "What each installer does"
above) is left as it is and listed under `failed`; the others are still
converged, and the exit code is 65. When load-lock is not wired to that
harness, as far as `setup` can tell (nothing found, and the broken file can be
read and does not name load-lock), it is only a finding.

The plan only uses moves the installers can reverse:

| Situation | Step |
|---|---|
| Claude Code plugin enabled **and** loose `install` wiring | `remove-loose`: drop the loose MCP server, hooks and `CLAUDE.md` section (the plugin provides them). The skill stays: the plugin ships none. Undo: `load-lock install --harness claude-code --legacy`. |
| Installer wiring incomplete, pointing at a missing copy, or hooks from several copies / duplicated, or an omac profile that does not grant the running copy | `install`: `load-lock install --harness <h>` from the running copy, which replaces the entries of every copy; installer-shaped hooks in the project's `.claude/settings.json` are removed first |
| Only an MCP registration or only the skill | `install` (moves up to the installer's rung) |
| Anything not written by `load-lock install` (plugin state, ACE entries, manual / npx entries, extra skill copies) | `manual`: printed with what to remove or run (`/plugin uninstall …`), never applied |

Guards, each turning an `install` into a `manual` step:

- a foreign entry sits in the slot `install` would overwrite (e.g. a
  hand-written `mcpServers.load-lock`);
- the Claude Code skill directory is managed by ACE (`.ace.json`);
- the running copy lives in the npx or opencode cache, which npm may prune
  (install globally first);
- `cursor` / `roo-code` write into the project, so they are only refreshed
  when the project already has their installer wiring.

`load-lock uninstall --harness <h>` still removes everything load-lock
added, after a converge as before it, except a policy section that lost its
end marker (left and reported, see "What each installer does" above). The
MCP instructions and the session-start brief end with a one-line pointer to
`load-lock setup`.

### Claude Code plugin

Instead of `install --harness claude-code`, Claude Code can load load-lock
as a plugin (issue #61). The repo root is a marketplace
(`.claude-plugin/marketplace.json`) listing one plugin, `load-lock-plugin`,
in `plugins/claude-code/`:

```text
/plugin marketplace add aron98/load-lock
/plugin install load-lock-plugin@load-lock
```

- **MCP server** `load-lock`, declared inline in `plugin.json` and started
  through the launcher (`--bin load-lock-mcp`). Tools are named
  `mcp__plugin_load-lock-plugin_load-lock__<tool>`.
- **Hooks** in `hooks/hooks.json`, the same as the loose install, timeouts
  included: `SessionStart` (policy + machine summary), `PreToolUse` (`check-command`: see
  [Heavy commands without a permit](#heavy-commands-without-a-permit)), `Stop` (offer
  continuation), `SessionEnd` (cancels what the session still waits for) and, on
  the first two and after `acquire` and `rejoin` (`PostToolUse`), the `async` +
  `asyncRewake` `await-offer` watcher ([its lifetime](#claude-code-idle-wakeup)). After `acquire` and `rejoin`,
  `tell-queued` shows the user a request that was queued.
  Each runs in shell
  form, one command string `node "${CLAUDE_PLUGIN_ROOT}/scripts/load-lock.mjs"
  hook claude-code <event>` with the root quoted (#63). Shell form is the
  long-documented hook shape; exec form (`command` + `args`) has no
  documented minimum Claude Code version. The string has no shell
  metacharacters, so ACE's `plugin_hooks_command_safe` check passes.
- **No skill and no CLAUDE.md section.** The policy arrives through the
  SessionStart hook (re-fired after compaction), and the full guide through
  the `agent_guide` MCP tool. Install the `load-lock` skill separately if
  wanted. The plugin is not named `load-lock`, so it doesn't clash with the
  skill on ACE (#64).
- **Runtime**: the plugin ships no `dist/`. See [Plugin launcher](#plugin-launcher)
  for how hooks and the MCP server find one.
- `plugin.json` `version` is pinned to `package.json` by `check-pins`. A
  pinned version keeps users on it until the next release changes it.

Combining the plugin with a loose `install --harness claude-code` is safe
(one session identity, duplicate hooks dropped by the daemon, #54), but
registers two MCP servers; keep one. Once the plugin is enabled, re-running
`load-lock install --harness claude-code` (or `load-lock setup --yes`) moves
the loose MCP server, hooks and `CLAUDE.md` section out (`--legacy` keeps
them), and `load-lock doctor --json` reports the mode (`claudeCodeMode`: `plugin`,
`loose`, `both` or `none`) and warns on `both`.

### Installing via ACE

[ACE](https://github.com/TNG/ace) imports artifacts from this repository.
ACE does not edit harness config itself: its `install_artifact` tool hands
the agent a download plus instructions, and the agent unpacks and wires it
(findings in issue #64). This repo provides one artifact per folder:

| Folder | ACE kind | What installing it gives you |
| --- | --- | --- |
| `skills/load-lock/` | skill `load-lock` | rung 0; unpacked into the harness's skills directory (e.g. `.claude/skills/load-lock/`) |
| `ace/mcp/` | MCP server `load-lock` (local, stdio) | rung 1; ACE returns a patch with `npx -y @aron98/load-lock@<version> mcp` for the agent to merge into the MCP config (e.g. `.mcp.json`) |
| `plugins/claude-code/` | Claude Code plugin `load-lock-plugin` | rung 2; ACE unpacks Claude plugins as skills-directory plugins (`.claude/skills/load-lock-plugin/`), not through `/plugin install` |
| `ace/opencode/` | OpenCode plugin (pointer) | rung 2; install the published `@aron98/load-lock` into `opencode.json` as above, not the folder (see [COMPATIBILITY.md](COMPATIBILITY.md#ace-listing-opencode-issue-79)) |

Install the MCP server **or** the Claude Code plugin, not both: the plugin
already bundles the server (two registrations are harmless, just
redundant). The plugin is not named `load-lock`, so it doesn't unpack into
the skill's directory. ACE updates what it installed (it writes an
`.ace.json` stamp next to each bundle); `load-lock setup` reports those
entries as `ace` and never rewrites them.

What has been checked (#104, 2026-11-27, Docker on macOS, details in
[COMPATIBILITY.md](COMPATIBILITY.md#ace-end-to-end-66-104)):

- **Claude Code loads the plugin from a skills directory.** With
  `plugins/claude-code/` copied to `<project>/.claude/skills/load-lock-plugin/`
  or `~/.claude/skills/load-lock-plugin/`, Claude Code 2.1.332 loads it as
  `load-lock-plugin@skills-dir`, runs its hooks with `${CLAUDE_PLUGIN_ROOT}`
  resolved to that folder, and serves its MCP tools. Checked with a stub
  model (real Claude Code, hooks and MCP server; no real model).
- **Clean machine, first use.** In a fresh `node:24` container with no
  load-lock, the MCP artifact's `npx -y @aron98/load-lock@<pin> mcp`, the
  skill's pinned `npx` command and the plugin's launcher each started a
  daemon on first use.
- **First session on a clean machine.** The plugin's hooks run `npx`
  `--offline`, so until something has fetched the runtime (the plugin's own
  MCP server does, on its first start) SessionStart prints a one-line
  install hint instead of the policy, and the idle watcher stays off for
  that session. The cold `npx` fetch took 25–30 s in these runs, close to
  Claude Code's 30 s MCP connect timeout; on a slower network the first
  session may not get the tools either. Later sessions are normal. A global
  `npm i -g @aron98/load-lock` avoids this.

Not checked: an ACE repo sync of this repo (needs an ACE instance; #98
records one real import of v1.6.0, the re-import after its fix is not
recorded), ACE's `install_artifact` flow itself (the checks above copy the
folders the way it documents), the OpenCode artifact, and the plugin
installed from a skills directory with a real model.
`load-lock setup` still lists an ACE-installed Claude plugin without
counting it as an active plugin.

## The daemon

- State dir: `~/.local/state/load-lock` (Windows: `%LOCALAPPDATA%\load-lock`;
  override `LOAD_LOCK_STATE_DIR`).
- Socket: `<state dir>/daemon.sock` (Windows: named pipe
  `\\.\pipe\load-lock-<user>`; override `LOAD_LOCK_SOCKET`).
- Sandbox socket: `<state dir>/sandbox/daemon.sock`, alone in its directory:
  what [sandboxed clients](#sandboxes) are given (not on Windows). When it
  cannot be opened, `doctor` says why and the main socket still serves.
- Output of the `run_with_permit` jobs: `<state dir>/jobs/`, one file per job,
  removed when the job is over (after a day, by a later job, when the process
  that started it was killed). A file is left there, to remove by hand, when
  nothing proves that its job is over: the name of the host or the container
  changed since, or the process was killed just as the job started
  (`starting_*.log`). As with a shell redirection, a file takes as much disk as the command
  writes, a command fails to write once the disk is full, and
  `> /dev/stderr` or `> /dev/stdout` in a script empties it first, on Linux:
  `>&2`, or `>>`, does not. A process that leaves the process group of its job
  (`setsid`, a server that detaches) goes on writing to the removed file, whose
  space is freed when it ends: give it a log of its own.
- Permissions (not on Windows): the state dir, `jobs/` and `sandbox/` are `0700`, the
  sockets and every file `0600`, whatever the umask. Each daemon start applies
  them to what is already there, but for `jobs/`, restricted when a job starts;
  its files are created `0600`. A state dir named by `LOAD_LOCK_STATE_DIR`
  that already exists keeps its own mode; its files and sockets are still
  `0600`. What cannot be set is listed in the warnings of `status`.
- `LOAD_LOCK_SOCKET_MODE`: `0600` (default) or `0660`, to
  [share the daemon with a group](#sharing-the-daemon-with-a-group). Any other
  value counts as `0600`, with a warning in `status`. It applies to the
  sandbox socket only.
- **Auto-spawns** on the first tool call or command that needs it, which takes
  about 0.3 s longer; no service unit needed. A daemon that is stopped or has crashed stays so
  until then: the start of a session, a compaction, heartbeats, the status added
  to an OpenCode model call, the cleanup at the end of a session and the
  dashboards never start one. A session that starts without a daemon is told so,
  and what starts one. Set
  `LOAD_LOCK_NO_SPAWN` to any non-empty value except `0` to forbid
  spawning (client-only mode for sandboxes — see
  [Sandboxes](#sandboxes)).
- `LOAD_LOCK_LOWER_PRIORITY=off`: the daemon lowers no job (see "When the CPU runs short").
- `LOAD_LOCK_SWEEP_MS`: interval of the liveness sweep in whole milliseconds,
  50 to 60000 (default 5000; any other value means the default). Meant for
  tests.
- `LOAD_LOCK_DAEMON_BIN`: the daemon entry (`dist/core/daemon-main.js`) that a
  client spawns in place of the one of its own copy. Meant for tests.
- Also honored by the shared client: `LOAD_LOCK_LABEL_PREFIX` (prefix for
  holder labels; see Sandboxes).
- `LOAD_LOCK_SESSION`: the session an adapter runs `acquire` or `rejoin` for,
  to name again in `cancel --ended-session`. Set by the Hermes plugin.
- Files: `config.json` (settings + history), `journal.json` (held permits +
  queued requests), `learnt.json` (what each job needs, from its last runs), `daemon.json` (pid, plus since #52 the daemon's
  `packageRoot` and `version`), `runtimes.json` (known runtime copies, see
  below), `spawn.lock` (bootstrap race guard), `daemon.lock` (held by the running
  daemon; one left by a crash is replaced at the next start), `daemon.log` (one line per
  start, stop, damaged file or failed write; becomes `daemon.log.1` at 1 MiB),
  `config.json.corrupt` / `journal.json.corrupt` / `learnt.json.corrupt` (the latest damaged file the
  daemon set aside at start, or a copy of the journal when it left entries
  out).
- **Known runtime copies** (since #52): every client envelope carries its
  package root (`clientRoot`); the daemon ignores it on the sandbox socket,
  else validates it (a package.json
  naming `@aron98/load-lock`; the version is read from disk, not trusted
  from the client) and records `{path, version, lastSeen}` in
  `runtimes.json`, deduped by real path, pruning copies whose path is gone.
  Small entry points (skill, plugin launchers) can read `daemon.json` /
  `runtimes.json` to find an existing runtime without npx; `doctor --json` lists
  them as `daemonRuntime` and `knownRuntimes`.

```sh
# hello + pid + daemon version, and a protocol difference; "not running" and exit 69 without a daemon, which it never starts
load-lock service status
# ensure running (idempotent), and say whether one already ran; refusals name the conflicting pid
load-lock service start
# SIGTERM → bounded wait → SIGKILL; verifies the socket is free
load-lock service stop
# stop then start; both phases reported; failures name the phase
load-lock service restart
```

`service stop` is honest, not fire-and-forget: it signals the pid the
answering daemon gives (never one that only `daemon.json` gives; a daemon that
does not answer is reported with nothing signalled), or, when nothing listens
because the socket file was deleted, the live process that `daemon.lock` names
(`--timeout <ms>` bounds the wait, default 5s). Without `LOAD_LOCK_SOCKET`, when
nothing answers on the default socket, it stops the daemon that answers on the
socket `daemon.json` names, if both give the same pid. It escalates to SIGKILL if the
socket still answers, and only reports success once the endpoint is
verifiably free (stale `daemon.json`/socket files are cleaned up either way).
`service start` refuses loudly when something else owns the endpoint —
naming the conflicting pid.
`service restart` (since #38) composes the same two hardened phases and
reports both lines; a failure names the phase and reason
(`restart failed in the STOP phase: ...` / `... in the START phase ...`).
`stop`, `restart` and `update` say how many requests were waiting, queued or
offered: they are back in the queue once a daemon runs.
Stopping when nothing runs is not an error: the start phase simply spawns a
fresh daemon.

### Sharing the daemon with a group

By default only the user who runs the daemon reaches it. To let the members of
a group share its budget, set `LOAD_LOCK_SOCKET_MODE=0660` where every client
that may start the daemon sees it, then `load-lock service restart`. The
sandbox socket becomes `0660` and the directories that lead to it `0710`; the
main socket and the state files stay `0600`. A group member then points `LOAD_LOCK_SOCKET` at
`<state dir>/sandbox/daemon.sock`, with `LOAD_LOCK_NO_SPAWN=1`, and can do all
that the CLI does, `configure` included.

The socket takes the primary group of the user, or the group of its directory
when that has the setgid bit, which the daemon keeps:

```sh
STATE=~/.local/state/load-lock
chgrp devs "$STATE" "$STATE/sandbox" && chmod g+s "$STATE" "$STATE/sandbox"
LOAD_LOCK_SOCKET_MODE=0660 load-lock service restart
```

The group also needs to go through the directories above the state dir. One
named by `LOAD_LOCK_STATE_DIR` keeps its own mode: give it `g+x` yourself.

## Plugin launcher

Plugin and ACE bundles are git folders without `dist/`, so their hooks and
MCP server go through a committed, dependency-free launcher,
`plugins/claude-code/scripts/load-lock.mjs` (issue #60; plain ESM, Node
built-ins only, no build step):

```sh
node plugins/claude-code/scripts/load-lock.mjs hook claude-code stop   # any `load-lock` CLI args
node plugins/claude-code/scripts/load-lock.mjs --bin load-lock-mcp     # the MCP server
```

It runs the first runtime it finds:

1. `load-lock` on PATH, when its version is at least the launcher's pin;
2. else the newest known copy at least the pin from the state dir
   (`runtimes.json`, `daemon.json`'s `packageRoot`; see #52 above);
3. else `npx --yes --package=@aron98/load-lock@<pin> -- <bin>`.

Branches 1 and 2 run the copy's compiled entry (`dist/cli/main.js` /
`dist/mcp/main.js`) with the launcher's own `node`, so no shell and no
`.cmd` shim is involved. For npx it prefers the `npx-cli.js` shipped next to
`node`, falling back to `npx` (POSIX) or `npx.cmd` through a shell
(Windows); `LOAD_LOCK_LAUNCHER_NPX_CLI` names another `npx-cli.js`, without
fallback, for tests. The pin is kept equal to `package.json` by `check-pins`.

Hook mode (`hook ...`) never breaks or stalls a session:

- npx runs with `--offline` (npm cache only), so a cold cache fails in
  well under a second instead of downloading. The MCP server's npx start
  is online and warms the cache for later hooks.
- The run is bounded by `LOAD_LOCK_LAUNCHER_TIMEOUT_MS` (default 15000;
  the process group is killed). Not applied to the long-lived
  `await-offer` watcher.
- Any failure exits 0; exit 2 passes through (the `asyncRewake` wakeup).
  A failed SessionStart that printed nothing prints one line instead of the
  policy: how to install load-lock when no runtime was found or npx failed,
  else that the one it names failed or was stopped at the time limit.

The MCP server mode passes the runtime's exit code through and reports a
missing runtime on stderr. `LOAD_LOCK_LAUNCHER_DEBUG=1` prints the chosen
branch to stderr.

**Measured latency (PATH branch).** On a Linux box (Node 22, 32 cores, warm
file cache, daemon running), median over 20 runs:

| Hook | Direct `node dist/cli/main.js` | Through the launcher |
|---|---|---|
| `hook claude-code stop` | 31 ms | 52 ms |
| `hook claude-code session-start` | 32 ms | 52 ms |

So the launcher adds about 20 ms (one extra Node start plus PATH/package.json
lookups). A warm npx (`--offline`) run adds about 0.2 s; a cold one fails in
about 0.2 s.

## A permit another call may give back

When two calls of one agent rely on the same request, `wait_for_turn` (or
`load-lock wait`) may find the permit claimed by the other call, with no work
started under it. If that call is given up, the permit is offered again and its
token is refused. The wait therefore looks again for up to 3 s, never past its
own `timeout_ms` nor half of the time left to start the work, and claims the
permit if it is offered again. It answers at once when its own claim was
answered or when work has started.

A token can still be refused (`stale_token`) when the other call is given up
after those 3 s, or after a wait that ended sooner: near its `timeout_ms` or
the start deadline, or a check with `timeout_ms: 0`. Ask for the permit again with `acquire` and the same
`op_key`, or wait again: the request keeps its turn as long as the new offer
stands (30 s by default). After that it is paused: `rejoin` puts it back in the
queue, at the end.

## Claude Code idle wakeup

The `await-offer` watcher wakes an idle Claude Code session when its offer
arrives. `SessionStart`, the tools `acquire` and `rejoin`, and `Stop` start one
unless one already runs for that Claude Code process. It ends:

- at once when the session has nothing queued or offered, when the daemon
  cannot be reached, or in a `claude -p` run of one prompt, which it could not
  wake;
- when it has told the session of an offer (each is told once, by the watcher
  or by the `Stop` hook);
- once what the session waited for is claimed, cancelled or paused. While a
  permit of the session is claimed and no work has started under it, the watcher
  stays up to 3 s more: a call given up may give the permit back, which is then
  offered again;
- `LOAD_LOCK_AWAIT_MS` milliseconds after it started, 4 hours (14400000) by default. The
  hooks have a `timeout` one minute above that default (14460 s), at which
  Claude Code stops the watcher: a higher `LOAD_LOCK_AWAIT_MS` has no effect
  past it. A value that is not a positive number means the default.

An offer that comes after that wakes nobody: the session finds it, or its paused
request, at its next load-lock call.

After an update of a loose install, `load-lock setup --yes` adds the hooks it
lacks; the plugin brings its own.

## Update lifecycle

The daemon is long-lived, so an update (`npm i -g @aron98/load-lock@latest`,
or opencode refreshing its plugin copy) leaves the running daemon on stale
code. The **version handshake** closes that gap (v1.3.0+):

- Every client envelope carries `clientVersion`; `hello`/`status` replies
  carry `daemonVersion` (the package version of the code the daemon runs).
- When a **newer** client contacts an older daemon, the daemon finishes
  answering, then looks for code at least that new: its **own copy**, if it
  was updated in place, else the **PATH install**. If one qualifies it
  **self-restarts** onto it: it persists the journal, drains all
  connections, respawns, and exits. The respawn inherits a
  `LOAD_LOCK_RESTARTED_FOR` marker, so it cannot loop.
- When neither qualifies (the newer client is, say, an npx copy) the daemon
  **keeps running**. Run `load-lock service restart` from the newer copy
  (`npx -y @aron98/load-lock@<version> service restart`) to move it. The
  newer client's own path is never run by the daemon.
- Clients that were connected see a disconnect and simply reconnect to the
  fresh daemon.
- **What survives a restart:** held permits are journaled and reconciled
  conservatively (tracked jobs re-checked for liveness, same permit tokens
  valid; dead jobs released); queued *and offered* requests are journaled and
  re-queued FIFO with the same request ids (idempotent re-acquire keeps
  working). Offered entries restart as queued and are re-offered with fresh
  tokens — pre-restart offer tokens are invalid, exactly as for any restart.
  Paused requests stay paused, and can still rejoin.
- Skew is visible before it heals: `load-lock status`, `service status`,
  `doctor`, and the dashboards show "daemon vX, installed vY" and how to move
  the daemon; `doctor` actively waits a few seconds to see whether the
  daemon came back on the new version.

### `load-lock update` (since #38)

The update command checks npm for a newer version, classifies where *this*
copy lives **before touching anything**, and applies the update via the
detected package manager — or refuses honestly rather than guessing:

| this copy is...                       | `load-lock update` does                                            |
| ------------------------------------- | ------------------------------------------------------------------ |
| bun global (`~/.bun/install/global/…`)  | `bun i -g @aron98/load-lock@latest`                                |
| npm global (under `npm root -g`)        | `npm i -g @aron98/load-lock@latest`                                |
| opencode's cache copy (`$XDG_CACHE_HOME` or `~/.cache`, then `/opencode/…`, on every platform) | refuses — opencode manages this copy and refreshes it on its own schedule |
| npx cache copy (`~/.npm/_npx/<hash>/…`, since #57) | refuses — it is whatever version the launching `npx -y @aron98/load-lock@<pin>` pins; bump that pin (MCP/skill config or ACE artifact) |
| a git checkout (nearest `.git`, with no `node_modules` in between) | refuses — update it via your git workflow (`git pull` etc.)        |
| anything else                           | refuses — "cannot tell how this copy was installed"                 |

npm is started without a shell: from `PATH`, or on Windows, where it is a
`.cmd` script, as the `npm-cli.js` shipped next to `node`, found as the
Claude Code plugin's launcher finds `npx-cli.js`. When npm is not found, the
command says so and what to run by hand. The Windows part is tested with
planted files on Linux, not on a real Windows.

After a successful apply it runs `service restart` explicitly, so the
daemon moves onto the new code immediately (the version handshake remains
the safety net, not the primary means). The package manager's output is
shown live, on stderr with `--json`: stdout then holds the report alone, or
nothing when the update failed. `--check` is a dry run that touches nothing and uses
script-friendly exit codes:

- exit `0` — up to date (or this copy is ahead of the registry)
- exit `1` — an update is available (including the honest refusals above:
  the update *exists*, this copy just cannot self-apply it)
- exit `70` — failure (npm not found, registry unreachable, package manager
  failed, or a refusal in apply mode)

Reports are prose for humans and `--json` structured objects for agents
(`state`: `up-to-date` | `update-available` | `refused` | `updated`).

### Adapter-init drift notice

The mirror problem is a *newer adapter copy* with an *older CLI on PATH*
(typically: opencode refreshed its private cache copy, the global install
was never updated). At init, the OpenCode plugin and the MCP server compare
their own version with the PATH-resolved CLI copy's `package.json` and
surface **one clear notice** naming the exact command (`load-lock update`),
on stderr and in the injected context / MCP `instructions`. Notify only —
**nothing is ever auto-installed**. Honest limitation: a harness session
that was already running keeps the *old* adapter code in memory until the
harness itself restarts, so the notice fires from the new copy at its init
— sessions started before a refresh see it on their next restart.
The same check covers **npx-vs-PATH skew** (#57): an MCP server launched
via a pinned `npx -y @aron98/load-lock@<pin>` runs from the npx cache, and
when that copy is newer than the PATH CLI the notice names it as the npx
copy. The `node_modules/.bin` directories of `PATH`, which npx and npm put
first, do not count as the installed CLI. (The reverse — a pin older than the PATH CLI — is not flagged here.)

Limits, stated honestly: the daemon moves by itself only when its launching
copy was updated *in place* (the normal `npm i -g` case) or the PATH install
is new enough; `load-lock service restart` moves it onto
the current CLI copy. See the multi-copy notes in
[COMPATIBILITY.md](COMPATIBILITY.md#multiple-copies-of-load-lock-opencode).
Pre-1.3.0 daemons do not answer the handshake and never self-restart —
`service restart` (or `service stop` followed by any load-lock command)
moves them onto current code. The restart behavior itself is live-verified
on Linux by the test suite (`src/test/update.test.ts`,
`src/test/runtimes.test.ts`) with planted copies. The `update`
command's stop→start compositing, its refusals, `--check` exit codes, and
the adapter-init drift notice are live-verified on Linux by
`src/test/update-command.test.ts` — with a **stubbed npm and a planted
copy**; no test ever contacts the real npm registry or installs
anything, so the genuine `npm i -g` round trip is contract-tested, not
live-tested.

### Plugin in-memory staleness (issue #39)

The daemon heals itself via the handshake, but the **opencode plugin does
not**: opencode loads plugin code **once per process at startup** and never
hot-reloads it. After `npm i -g @aron98/load-lock@latest` (or opencode
refreshing its plugin cache for *new* sessions), an already-running opencode
session keeps executing the **old copy in memory** — even though the panel
and dashboards reconnect to the daemon just fine. A stale in-memory plugin
is not a reconnect failure; restarting opencode is the only way to pick up
the new plugin code.

To make that visible instead of mysterious (v1.4.1+):

- The dashboards (TUI panel and `load-lock dashboard`) periodically compare
  the running copy's version with the PATH-resolved `load-lock` install.
  When the PATH CLI is newer, the panel shows
  `note: plugin updated — restart opencode to pick up vX (this session
  still runs vY; opencode does not hot-reload plugins)`; the CLI surface
  says the running copy is stale instead.
- When the daemon itself restarts onto a **different version** (update
  self-restart, or a manual restart of a newer install), the reconnect note
  names it: `daemon restarted onto v1.5.0 (was v1.4.0; pid N); event
  history re-synced`.
- If a harness pruned the running copy's plugin-cache directory mid-session
  (making the on-disk daemon entry vanish), client auto-spawn falls back to
  the PATH-installed CLI's daemon instead of failing with ENOENT forever.
- Recovery story: the daemon side is automatic (handshake self-restart);
  the plugin side needs exactly one action — **restart opencode**. Until
  then everything keeps working; only the plugin's code (and its notes)
  is one version behind.

The reverse direction — a *newer* adapter copy with an *older* CLI on PATH —
is #38's [adapter-init drift notice](#adapter-init-drift-notice), above.

Verification split (honest): live-verified on Linux by
`src/test/reconnect.test.ts` against real daemons — the daemon-kill
auto-respawn reconnect (the H1 repro), the failed-initial-connect recovery,
and the vanished daemon entry not crashing the host (real ENOENT spawn
through the compiled client). Contract-tested — mock client / planted
fixture PATH layouts, no version is ever really upgraded in a test — the
"restarted onto vX (was vY)" note wording, install-drift detection and its
per-surface hints, and the `resolveDaemonEntry` fallback table. The genuine
`npm i -g` + opencode-cache-refresh round trip is inspected, not
live-tested.

## Configuration

All configuration is agent-editable through tools (no file editing for
ordinary use) — MCP `configure` / plugin `load_lock_configure` /
`load-lock configure`. Updates are compare-and-swap on a version number
(`expected_version` prevents silent overwrites), validated, persisted with
author + reason, and appended to a visible history (last 50 changes).

```sh
load-lock configure --capacity 2 --reason "host has 16 cores" --author ops
load-lock configure --offer-timeout-ms 60000 --reason "model turns can be slow" --author agent
load-lock get-config
```

Defaults: one pool `heavy` capacity 1 · offer window 30s · blocking wait 5s ·
turn-wait cap (`maxTurnWaitMs`, bounds `wait_for_turn`, `wait_for_completion`
and `load-lock wait --id/--job`) 10min ·
start deadline 120s · untracked lease 15min. Valid ranges:
offer window 1s–10min, wait 0–10min, turn-wait cap 1s–1h, start deadline 1s–1h, lease 60s–24h
(at least two heartbeats; a shorter lease already saved, down to 10s, is kept).
Durations are integers in milliseconds. A change with a wrong type, an unknown
key or nothing in it gets an `invalid` error naming the field or the valid
keys, and changes nothing.

Semantics of changes:

- **Capacity increase** — queued requests are admitted immediately (FIFO
  offers); outstanding offers keep their reservations.
- **Capacity decrease** — current holders finish untouched; new admissions
  are delayed until usage fits. A queued request of a weight above the new
  capacity stays at its place and blocks those behind it until the capacity is
  raised or it is cancelled; `load-lock status` says which. A paused one above
  it is refused when it rejoins, and stays paused.
- **Capacity 0** — the pool is paused: requests of weight 1 queue, and are
  admitted once the capacity is raised.
- **Pools** — an unknown pool name is refused, so that a typo makes no pool:
  `--create` (`create: true` beside `capacity` in the tools) makes one, and
  `--remove` (`remove: true` alone) removes one. A pool with live requests and
  the last pool cannot be removed. `acquire` uses `heavy` when no
  pool is named: once `heavy` is removed, every caller has to name one.
  The name of a new pool is made of letters, digits, `.`, `_` and `-`, 64
  characters at most. A pool already stored under another name keeps working,
  and can be resized or removed; the status line of a new session calls it
  "another pool".
- **Mode** (`--mode fixed|auto`, `mode` beside or instead of `capacity` in the tools; `fixed` by default) — whether the capacity
  decides how many jobs run, or what each is expected to need (see "The auto mode"). An older daemon refuses the change, and ignores a mode already saved.
- **Guidance per agent** (`guidance.agent`, tools only) — `remove: true` removes
  the entry of an agent; the 50 most recently updated are kept.
- **Footprints** (`--sample-footprint on|off`, `sample_footprint` in the tools; on by
  default) — samples the CPU and the memory of tracked jobs for `load-lock stats` and the forecasts (see
  "Diagnostics & recovery"). An older daemon refuses it. Off, the processes are still looked at as long as `lower_priority` is on.
- **Priority** (`--lower-priority on|off`, `lower_priority` in the tools; on by default) — makes the last
  job started give way while the machine is short of CPU (see "When the CPU runs short"). An older daemon refuses it.
- **Heavy commands** (`--heavy-commands refuse|remind|off`, `heavy_commands` in the tools; `refuse` by default) — what
  becomes of a heavy command that a session of Claude Code, Codex, OpenCode or Hermes is about to run without a permit (see
  "Heavy commands without a permit"). An older daemon refuses it.

```sh
load-lock configure --pool gpu --capacity 1 --create --reason "one GPU" --author ops
load-lock configure --pool gpu --remove --reason "GPU gone" --author ops
```

### The auto mode

By default a pool runs as many jobs as its capacity says, whatever they need. In the auto mode it starts the first of the
queue when what it is expected to need fits beside the jobs that run, by the forecasts of `load-lock stats`. It is off
unless you turn it on, and it is worth only what these forecasts are worth on your machine, so check them first:

1. Let your usual jobs run for a week with the footprints on.
2. `load-lock stats` shows for each job the memory of its last run and the gap to the forecast it had then, and
   `load-lock explain "<command>"` its last runs.
3. Turn the mode on when at least 9 runs out of 10 stayed under their forecast of memory.

As an example of what does not reach it: on the machine where the mode was built, 51 runs out of 63 did (81%), and only
4 out of 9 whose forecast came from runs of the job itself, the only ones that the mode uses. The highest of these took 1.97 times its forecast, about 290 MiB more.

```sh
load-lock configure --mode auto --reason "forecasts checked over a week" --author ops
load-lock configure --mode fixed --reason "back to the capacity" --author ops
```

- A job whose needs are not known from runs of its own runs alone in its pool, as one asked without its command:
  `load-lock run` always gives it, `acquire` takes it as `command` (`--command`).
- A turn is given for one command. Asking for another one with the same op key is refused when it does not fit beside the other jobs: run the one
  it had, or ask for the other under another op key. Started all the same, it runs, and the answer (`warning`) says that it does not fit.
- When nothing runs in the pool, the first of the queue starts, whatever it needs. Nothing passes it when it waits.
- Memory is counted with a margin: 1.25 times each forecast, and 10% of the memory left free. The jobs of the other pools count for it too.
- The cores expected may add up to twice those of the machine: a build takes all the cores it finds, without needing them.
- Nothing is stopped, slowed nor limited for using more than its forecast. `load-lock status` and `load-lock top` say `above its forecast`.
- `load-lock status` and `load-lock top` show the memory and the cores set aside, what each queued job is expected to need, and what it waits for: another
  job, or the machine.

While the machine is short of something, nothing starts beside another job:

| | Short | Systems |
| --- | --- | --- |
| CPU | as in "When the CPU runs short", without its 10 s | all |
| Memory | all the work waits for memory at least 5% of the time (`full avg10` of `/proc/pressure/memory`) | Linux |
| Disk | all the work waits for the disk at least 40% of the time (`full avg10` of `/proc/pressure/io`) | Linux |

`full` is read rather than `some`: on a machine that worked normally, some work waited for the disk 58% of the time, and all of it 0.14%.

The capacity still counts. At 0 it pauses the pool, a weight above it is refused, and it applies as in the fixed mode while the footprints are off, not supported
or failing, or while the system does not tell how much memory is available: `load-lock status` then says so.

`inspect_machine` reports logical cores, cgroup v2/v1 CPU quota and memory
limits (containers respected — we never assume 2 cores means 2 jobs),
available memory, current load/memory pressure and the capacity of each pool, with an advisory
suggestion. Agents are expected to consult it before proposing capacity.

- **Suggested capacity** (`loadLock.suggestedCapacity`): one unit for each 8
  effective cores and each 8 GiB of memory, the scarcer of the two deciding,
  rounded down, at least 1. 16 cores and 27 GiB give 2. The memory installed is
  what counts: the system reports a little less, so up to 7% short of the next
  multiple of 8 GiB counts as that multiple (15.3 GiB as 16). A cgroup memory
  limit is exact, and so is a total memory below that of the host, which is how
  lxcfs shows the limit of a container: 15 GiB give 1.
  It is a rule of thumb for the default pool, `heavy`, from the size of the
  machine and not its load of the moment. Nothing applies it: the capacity
  changes through `configure` only.
  `load-lock doctor` tells when the two differ. A daemon of an older version gives none.

- **Limits.** Every cgroup from that of the daemon (`/proc/self/cgroup`) up to
  the root is looked at, so the limits of a systemd unit, scope or slice count:
  the tightest one wins, for the CPU and for the memory each. When that path is
  not under `/sys/fs/cgroup`, as in some containers, the figures of the root are used.
  Not looked at: `memory.high` (`MemoryHigh=`), which slows a cgroup down and does
  not cap its memory.
- **CPUs that may be used.** The effective cores are no more than the CPUs that
  the daemon may run on: `AllowedCPUs=`, `--cpuset-cpus` and `taskset` count, on Linux.
- **Whose limits.** Those of the daemon, which runs in the cgroup of the client
  that started it. An agent under a tighter limit of its own is not covered: it
  reads the figures of the daemon. The other way round, a daemon started from a
  limited unit reports the limits of that unit to every agent, until it restarts
  from elsewhere (`load-lock service restart`). So does one started by a command
  under `taskset`, whose CPUs it inherits.
- **CPU pressure.** The load average is that of the whole machine. Under a CPU
  quota, the pressure is the higher of the load per logical core and of the share
  of the last minute in which work under the quota waited for a CPU (`cpu.pressure` of cgroup v2: above 2% is moderate, above 10%
  high). Work that just fills the quota does not wait, and reads as low. Only the
  cgroup with the tightest quota is looked at: work in it that waits for a quota of
  its own counts, and a wider quota above it that is used up does not. Where
  that file cannot be read, as with cgroup v1, the load per effective core is
  used, and work outside the cgroup counts.
- **CPU pressure on some of the CPUs.** When the daemon may run on some of the
  CPUs of the machine only, the load average is replaced by how busy these CPUs
  were over the last minute, whoever used them (`/proc/stat`, sampled every 5 s):
  above 60% is moderate, above 90% high. In the first minute of a daemon, that is
  since its start; the note tells the seconds. A quota counts beside it, as above; one
  whose `cpu.pressure` cannot be read is compared with the use of these CPUs. Not
  seen: how much work waits for these CPUs, so just full reads as overloaded. In
  the first second of a daemon, or where `/proc` cannot be read, the pressure is
  that of the load average, as if the CPUs were not restricted, over the effective
  cores when there is no quota: it may be off either way.
- **CPU pressure in an LXC, LXD or Incus container.** lxcfs replaces `/proc/stat`
  there with one that lists the CPUs of the container only, under the numbers of the
  host or from 0. All the CPUs it lists are then measured, as above, and the load
  average, which may be that of the host, does not count. With cgroup v1, lxcfs
  counts the work of the container only: that of others on the same CPUs is not seen.
  With its CPU view (`--enable-cfs`) and a quota below the CPUs of the container,
  lxcfs lists as many CPUs as the quota: with cgroup v2 these are not those where the
  container works, and are not measured. Nor are those of a daemon left some of the
  CPUs of its container only (`taskset`), when they are numbered from 0: the numbers
  may not be those of the host. With nothing measured, as in the first second of a
  daemon or after the CPUs of the container change too, the pressure is moderate,
  or high when work waits under the quota (`cpu.pressure`), and the note says that it
  cannot be measured. A container left all the CPUs of its host that are online is
  taken for the host. This comes from the source of lxcfs 4.0 to 7.0, and was not
  tried in a real container.
- **Memory in use.** Under a memory limit, the usage of the cgroup that has it,
  less its inactive file cache (`inactive_file` of `memory.stat`), which the
  kernel takes back when it needs memory. The memory pressure is that of the
  fuller of this cgroup and the machine, whose available memory is `MemAvailable`
  on Linux and, on macOS, the free, speculative, inactive and purgeable pages of
  `vm_stat`, or the free ones alone when it cannot be read.

### Heavy commands of a repository

A repository can say which of its commands are heavy, so that every agent
working in it gets the same answer. Put a `.load-lock.json` at its root:

```json
{
  "heavyCommands": [
    { "command": "npm test", "weight": 2, "opKey": "tests" },
    { "command": "docker compose build" }
  ]
}
```

`weight` (1 by default) and `opKey` are optional. The list is added to the
policy of a session at its start and after a compaction by the hooks of Claude
Code and Codex CLI and by the Hermes plugin (Hermes 0.18 or later, terminal on
this machine), and at every model call by the OpenCode plugin. The other
harnesses, and any wired with the MCP server only, do not get it, Cursor with its
hook included: name the commands in their instructions file.

- **Which file**: the nearest one from the working directory of the session up
  to the root of its git repository, never above. Each worktree reads its own.
  Outside a git repository, none is read.
- **What agents do with it**: they still ask for the permit themselves. The
  file runs nothing, and changes neither the capacity nor the configuration.
  They put the directory they run the command in before its `opKey`, so that the
  same command in two checkouts makes two requests.
- **It is not trusted**: agents get the entries as data, one JSON line each, not
  as instructions. The first 20 entries are listed, 4,000 characters in all, each text on one line, cut
  to 200 characters (a command then ends with `…`).
- **A file that is wrong** (malformed, over 64 KiB, unreadable, not a regular
  file, a link that leaves the repository) is ignored: the policy is the plain
  one, with one line that says what is wrong.

### Heavy commands without a permit

In Claude Code, Codex CLI, OpenCode and Hermes, a hook looks at each command before the shell tool runs it, those of
subagents and those sent to the background included. A heavy one without a permit does not
start: the agent reads which part is heavy, why, and how to get a permit.

What counts as heavy:

- **a declared command**, from the `.load-lock.json` nearest to the directory where it runs, among the 20 that the
  policy lists. It is the same command when it has the program, the words and the variables of the declaration, its paths leading to the
  same files. Options may be added (`npm test -- --verbose`, `make -j8 build`), but not a file, a target or an option that chooses where or on what it
  works (`-C docs`, `--workspace ui`, `--grep one`, or `TESTS=one` for a makefile): it may be much smaller then, so only what it took before counts. The value of an option added
  is written after `=`, or is a number: another word could be a target;
- **a job that took a notable part of the machine before**: expected to last 30 s or more, and to take
  an eighth of the effective processors on average (one at least) or an eighth of the effective memory at most. Only the runs of the job
  itself count (`load-lock explain "<command>"` shows them), not a guess from other jobs. When its duration is not known, its memory
  alone counts.

A command is recognised as a job is, whatever its wrappers, filters and paths, and each part of a line is looked at, where the `cd`
before it leads: `cd ui && npm test & npm run lint`, `( npm test ) &`, `bash -c "npm test"`.

What starts, with nothing said: a command that `load-lock run` runs; any command while the session holds a permit just
claimed, or started with `mark_started` (a permit whose tracked job runs is for that job only; in Claude Code and Codex, one taken in
this directory under an `agent_id` that somebody chose counts too, as nothing tells whose session it is); a command that is light, not
known, in a directory that only the shell can tell
(`cd "$DIR"`), in a command substitution (`$(npm test)`), or on a line that cannot be parsed (a loop, a here-document); and every command when the daemon does not
run or does not answer within a second. The hook starts no daemon. It adds about 0.1 s to each shell command, less in OpenCode, whose plugin checks it in its own process.

In Codex, the hook only runs once you have trusted it with `/hooks`. In Hermes, only the commands of a `local` terminal are looked at,
and only with a load-lock installed on the machine, not through npx.

`load-lock configure --heavy-commands remind --reason "..."` lets the command start and tells the agent with its result;
`off` turns the check off. This stays a help for agents that cooperate: a script is not looked into, nor what an agent runs with
another tool than its shell, and the other harnesses have no such check.

## Dashboard: watching the budget live

Two read-only viewers surface the machine-wide state in real time. Both use
the library's own client + protocol (`./shared/client`, `./shared/protocol`)
over the daemon's watch event stream — neither scrapes CLI output — and
both resume cleanly across daemon restarts (event-cursor `events since` +
journal recovery).

**The viewers never acquire a permit.** Watching the lock is light work by
construction: they only ever call `status` / `events` / `inspect` / `watch`.
The one admin action they expose — force-release — sits behind an explicit
select + confirm step and never runs automatically.

### `load-lock dashboard` (portable, any terminal)

```sh
# full-screen live dashboard (q quit, r resync)
load-lock dashboard
# render one frame and exit (pipes, scripts, CI logs)
load-lock dashboard --once
```

`top` is an alias of `dashboard` (same command, same flags).

Shows pools with capacity vs in-use, holder cards (label, reason, phase,
pid/pgid, age, start-deadline or lease countdown), offer cards with the
claim-window countdown, FIFO queue positions, paused requests, the recent
event feed, and the `inspect_machine` panel. It reconnects with backoff if
the daemon dies, and a daemon restart is announced and re-synced (event
ids start again at 1 in each daemon, which its `epoch` tells apart).

Both dashboards say in words when they have no live data:

- `CONNECTING`, then `RECONNECTING` while a lost or failed connection is
  retried. After 3 failed attempts in a row, in about a second, `DAEMON DOWN`
  with the reason. The dashboard keeps retrying, and goes live by itself; `r`
  retries at once.
- A dashboard never starts a daemon, `load-lock dashboard` included: where none
  runs, it is down until a load-lock tool call, or `load-lock service start`,
  starts one. A force-release from the OpenCode panel does start one.
- The last figures stay on screen under their age (`last update 40s ago`),
  with their durations stopped. Before a first answer, no pool is shown.

A pool that holds more than its capacity, as after a decrease, reads
`5/3 used · over by 2`. One in the auto mode shows instead the memory and the cores set aside, out of those of the machine.

A terminal too small for the whole frame shows `… N more` above the key hints.
`--once` and a pipe print no key hints and no colors, and fail when no daemon
answers; the live dashboard has no colors either with `NO_COLOR` set.

Zero extra dependencies: it renders text lines over the standard
alternate screen, so it works anywhere the CLI works. A repaint writes over
the previous frame without clearing the screen, and only when it changed.

### OpenCode TUI panel

The OpenCode installer also ships the package's `./tui` plugin export (a
companion to the main plugin, which is unchanged). Inside the opencode TUI:

- `/load-lock` (or the command palette) opens the
  **load-lock.dashboard** session panel **in-window** as a side panel —
  same data as `load-lock dashboard`, themed, live-updating, with the rest
  of the TUI layout still visible beside it.
- Every session screen shows an at-a-glance widget at the bottom of the
  right sidebar: `load-lock 0/3` colored by pool health (green ok, yellow
  full/queued, red not connected) plus a hint line. Without a connection it
  says so: `load-lock daemon down (0/3, 40s ago)`. Clicking it opens the
  dashboard; `/load-lock` is the fallback for terminals that don't deliver
  mouse events. The home screen keeps its `lock 1/1·Q2` footer indicator —
  the sidebar widget only renders on session screens, so the two never
  double-render.
- `r` resyncs, or retries at once without a connection; `x` opens force-release, which requires an explicit
  select + confirm, the confirm naming the agent and its reason — the panel
  itself is read-only.
- `Esc` closes the panel (the footer has always advertised this). It is
  deliberately inactive while a dialog — force-release, the command
  palette — is open, so Esc keeps cancelling the dialog instead of
  closing the panel underneath it.

The panel surfaces two kinds of operational notes inline (issue #39): a
`daemon restarted (onto vX)` line after the daemon restarts underneath the
session (event history is re-synced automatically), and — because opencode
never hot-reloads plugins — a `plugin updated — restart opencode to pick
up vX` hint whenever the PATH `load-lock` install is newer than the copy
this session is running. See "Plugin in-memory staleness" under
[Update lifecycle](#update-lifecycle).

The open command deliberately ships with **no global key binding** (issue
#28). Never bind unmodified single letters or letter sequences (the old
`gl`) at global scope: while the keymap engine waits for the next key of a
sequence it swallows the prefix, so plain `g` never reached the composer.
The obvious modifier chord, `ctrl+g`, is already the host's documented
default for `session.first` ("Navigate to first message") in opencode
>= 2.0.32, so binding it would shadow a host feature; per the issue's
fallback the command is unbound instead — the sidebar click, the command
palette, and `/load-lock` are the entry points. The `r` and `x` bindings are
`enabled` only while the dashboard panel is open. Whether the composer still
takes keys beside the open panel is not verified; an accidental `x` only opens
the force-release choice.

Verified live against opencode 2.0.32 (real pty session): the sidebar
widget renders with live daemon data, a mouse press on the widget opens
the dashboard in-window with the chat still visible beside it, plain `g`
types into the composer with no keymap interception, `ctrl+g` is not
intercepted by load-lock (the host's documented `session.first` default
is left untouched), and the `/load-lock` command appears in the slash
suggestions and opens the panel.
Earlier live verification (2.0.29): panel render, palette/slash entry
points, and the confirm-gated force-release flow. Click handling itself
is contract-level from opentui (mouse reporting enabled by default,
mouse-down events bubble to slot renderables) — the pty test above
exercises the full path; the `/load-lock` command works regardless.
Plugins configured in `opencode.json` that expose `./tui` are loaded
automatically by the CLI, so the published package needs no extra config.
For local development against a checkout, opencode also auto-discovers
plugins laid out like a package under `<project>/.opencode/plugins/<name>/`
(`index.ts` re-exporting the main plugin, `tui.ts` re-exporting
`./dist/adapters/opencode/tui.js`).

### Notes for other harnesses

`load-lock dashboard` is the dashboard for every harness (it only needs
the daemon, which every integration spawns). Harnesses without an in-app
UI surface get exactly that — no parity claims; see `docs/COMPATIBILITY.md`.

## Diagnostics & recovery

```sh
# one-screen usage of every command
load-lock help
# warnings first, then daemon, socket, state dir, log, machine, copies, harness hooks; --json for the whole report
load-lock doctor
# human view: usage, holders w/ phase+pid, offers, queue, paused, each with its request id
load-lock status
# what each job is expected to need, then how long permits were waited for and held; --json for the figures in ms
load-lock stats
# what a command is taken for, and where its forecast comes from
load-lock explain "npm test"
# forget what was learnt of a job, by its id or its command
load-lock forget <id>
# your own offers/queue entries (JSON)
load-lock pending
# the events so far, then new ones as they happen (grants, offers, releases, reclaims...), one JSON per line, across daemon restarts; with --since, only those after it
load-lock events --follow
# events after that one; all of them if the daemon restarted since
load-lock events --since <id> --epoch <epoch>
# holder diagnostics: tracked? alive? age, long-hold flags
load-lock recover list
# admin release: prints the holder and its job, then releases without asking
load-lock recover force-release --id <request-id>
```

`stats` starts with what each job is expected to need, by project: its runs, its duration, its cores
and its memory (a high value), what its last run used with the gap to the forecast it had then, and
the confidence: `good` from three runs, `low` below, `guess` when it comes from other
jobs of its family or its project. `status` and `top` show the same for each job that runs, with what it uses now.
Before you stop a job that `load-lock run` or `run_with_permit` does not run any more, `load-lock mark-stopping`
with its permit has nothing learnt of that run. How a forecast is made is in [ARCHITECTURE.md](ARCHITECTURE.md). Permits depend on it in the auto mode only (see "The auto mode").

`explain` takes a command between quotes, from the directory it would run in (or `--cwd`), or the
id of a job. It says the job and family the command is taken for, what of it was ignored, and
its last runs, those that taught nothing included. The command is not run. When commands that differ by their
files or their variables have been taken for one job by mistake, `load-lock explain "<command>" --apart`
has that one learnt apart from then on, with its past runs; `load-lock forget` with its id
removes these runs and has it learnt with the others again.
`load-lock forget <id>` removes a job from the disk, and `forget --all` every job. Values of commands are never kept:
names show `…` in their place. Jobs are forgotten after 90 days without a run, and 500 are kept.

The rest of `stats` helps to choose the capacity. It gives the count, the median and the
longest wait (from the request to the permit) and hold (from the permit to its
end) of the permits that ended since the daemon started. Permits taken back
(never started, lease expired, force-released) are counted apart, and those
given back because no command could start are left out. An operation is
the op key, or the reason for a `load-lock run` without `--op-key`. The daemon
keeps in memory the last 100 permits of each of the 200 operations used last, and
writes none of it: a restart empties these figures, not what was learnt of the jobs. `stats`, `explain` and
`forget` start no daemon, and exit 69 when none runs.

`stats` also gives two figures per operation, in a table of their own: `cores`, the median over its permits of
the average number of cores in use, and `memory`, the most memory met in a sample. The daemon samples the
processes of each tracked job: the descendants of its command, those of its process group,
and on Linux those that left both, when `load-lock run` or `run_with_permit` started
the job. In `--json`, `footprint.latest` gives the last job: its CPU time, its duration, its
exit code, and whether it was alone. Only the forecasts, and the auto mode of a pool, use these figures, which
`load-lock configure --sample-footprint off --reason "..."` turns off. The processes are still looked at to lower
a job (see "When the CPU runs short"): add `--lower-priority off` for no sampling at all.

| | Read with | CPU time of processes that ended between two samples | Memory (`footprint.latest.memory`) | Verified |
| --- | --- | --- | --- | --- |
| Linux | `/proc` | counted once their parent waited for them | `pss`: shared pages are divided among the processes | against a cgroup, on the same runs |
| macOS | `ps` | missed | `rss`: shared pages are counted for each process | the reader alone, on macOS 15; the daemon is not |
| Windows | PowerShell (WMI) | missed | `private`: shared pages are left out | the reader alone, on Windows Server; the daemon is not |

On Linux the sampling costs under 1% of one core, measured on 16 busy cores with 600 processes: 0.5 to 0.6 s of CPU
time for a job of a minute, 0.1 to 0.3 s for one of a few seconds. On macOS and Windows,
where each sample lists every process, it may take 5% of the time. What the figures do not tell:

- A job shorter than a second has no figure, or than 3 s on Windows, where PowerShell starts first; a peak of memory between two samples, 2 s apart at most
  for an old job on a machine that is not overloaded, is missed. On Linux, the memory that forked
  processes share is read when the time allowed lets it be, and estimated until then from what each
  has beyond its parent: too low when both allocated since, too high when the parent freed what they
  share. For the processes of another user, or that the system protects, it stays an estimate. The CPU time used after the last
  sample, as to free a large memory, is estimated from the average.
- What another program runs for the job is missed: the containers of `docker run` and
  `docker build`, a build server that ran before. A permit without a process has no figure.
- The page cache is not counted: a job that reads large files uses more than its figure.
- Permits attached to processes of one group, as those a shell started in the
  background, each get the figures of the whole group.
- After a restart of the daemon, or when the setting is turned on, a job already
  running is measured from then on. Turned off before a job ends, it gives no figure for it.

When the processes cannot be read, `stats` says why, and so does the log of the daemon.

### When the CPU runs short

Nothing is changed while there is enough CPU, whatever a job uses. When the machine has been short of it for 10 s in a
row, the daemon makes the tracked job that started last give way to the rest: the other jobs, and the applications of
the user. The next job follows after another 10 s, only when all that is not lowered still takes 80% of the processors. A look comes
with each sample of the processes, usually 1 to 5 s apart. `load-lock status`, `load-lock top` and the events
`lowered` and `priority_restored` tell it, and what the job lasts is not learnt.
`load-lock configure --lower-priority off --reason "..."` turns it off, and `LOAD_LOCK_LOWER_PRIORITY=off` in the
environment of the daemon does, whatever the configuration.

| | Short of CPU | How a job gives way | Given back |
| --- | --- | --- | --- |
| Linux desktop: systemd of the user, cgroup v2 with its `cpu` controller | some work waits for a processor at least 10% of the time (`/proc/pressure/cpu`), and the processors that the daemon may use are 90% busy | its processes go to a systemd scope of their own, `load-lock-<request id>.scope`, with a CPU weight of 10 instead of 100 | yes |
| Linux without it, or when the job cannot be moved | the same | nice 10, on each thread | no: Linux refuses it without privileges, so the job stays lowered until it ends |
| macOS | a load of 1.25 for each core, and processors 90% busy | nice 10 | no, for the same reason |
| Windows | processors 95% busy | priority class "below normal" | yes |

In each case something else than the job must use some CPU too: 3% of the processors, and at least a tenth of one. The weight, or the
class, comes back once the CPU has been enough for 30 s, or once nothing else asks for it; twice as long after each time, so that a job does not go back
and forth. A system that gives no figure, such as Linux without pressure figures (`psi=0`), changes nothing.

The thresholds come from these measures, on two processors of a Linux desktop:

| | Work waits | Processors used |
| --- | --- | --- |
| One process for each processor | 0 to 3% | all |
| The same, and a program that wants a fifth of a processor, and gets half of it | 11% | all |
| `tsc` alone: its own threads wait for one another | 26 to 37% | 60% |
| Two `tsc` | 58 to 74% | 93% |
| Two busy processes for each processor | 100% | all |

What a lowered job gets, with two busy processes in each of two terminals, on the same two processors
(`node scripts/check-lowering.mjs`, systemd 259, kernel 7.0):

| | Job | Other program |
| --- | --- | --- |
| Same weight | 50% | 50% |
| Job lowered | 9% | 90% |
| Job lowered, the other program ended | 100% | - |

The last figure was 90 and 97% in other runs, with no processor left idle: other programs of the machine had the rest.

What to know:

- The nice value alone does nothing between two terminals of such a desktop: the kernel shares the CPU evenly
  between their groups. It works inside one group, and where there are none. The kernel may also group processes by session (`sched_autogroup`), with the same effect.
- A job is moved only when it loses nothing by it. It keeps its place, and gets nice 10, when its group or a slice above has a
  limit, a weight or protected memory of its own, when it is alone in its unit (`systemd-run`), when it is in a group made
  inside a unit (a container), or in the session of a login without a desktop (SSH), which may outlive the systemd of the user.
- Once moved, the job is counted apart from its terminal: its new memory, its number of tasks, and what `systemd-oomd` may stop.
  Stopping the unit of the terminal does not stop it any more. Its parent, process group, output and exit code are the same.
- The scope lives as long as the processes of the job, and goes with the last one. When a job still runs as the daemon stops, the next daemon takes over.
- Never lowered: a permit without a process, one taken from a sandbox, one given with `attach_pid` to a process that holds the
  agent, or by a caller that does not tell whether it does, as an older client and any on Windows, and a job that was running
  when the daemon was updated from a version without this.
- The containers of `docker run` are not processes of the job: they keep their share.

`doctor` starts the daemon when none runs. It exits 69 when it cannot reach one,
and 0 with warnings only. A `capacity` line gives the capacity of the pool `heavy`
and the one that `inspect_machine` suggests when they differ: it is not a warning. The figure follows the limits of the
daemon, which may be tighter than those of the machine (see "Whose limits" above).
A pool paused with a capacity of 0 gets none.

### Exit codes

`load-lock help` prints them too.

| Code | Meaning |
| --- | --- |
| 0 | Done. For `wait --job`: the job has ended, whatever its own exit code, which the daemon does not know. |
| 1 | `update --check`: an update is available. |
| 64 | Usage: the command line is wrong, nothing was done. |
| 65 | Refused by the daemon (invalid value, unknown request id or pool, `version_conflict`), or a config file left as it is. |
| 68 | Not granted yet (queued, paused, denied), or the job of `wait --job` still runs. |
| 69 | An offer, a request or a permit that cannot be used as asked: `offer_expired`, `stale_token`, `wrong_state`, or `denied` as another agent's. For `acquire` and `wait --id`: the work of this request already runs; the JSON still says `granted`, with its `phase`, and stderr what to do. For `wait`: a request that is gone, whose id is unknown, or that is live under another agent id, then given as `owner_agent_id`: do not acquire again. For `doctor`, `service status` and `stats`: no daemon runs, or none answers. |
| 70 | Internal error, daemon unreachable, failed `service` or `update`. |

`load-lock run` exits with the code of its command; its own codes are below.

Recovery policy summary:

- Held permits with a tracked live process are **never** revoked for being
  old — long holds are flagged in diagnostics, nothing more.
- A tracked permit auto-releases when its process (or process group) is
  confirmed dead — including background children that outlived the shell.
  `load-lock run` then exits with the command's code, says on stderr that the
  permit is still held, and the sweep releases it when they end. When `load-lock run`
  was killed before it could tell the exit code, the release comes one sweep later.
- `load-lock run` exits with the command's code, 128 + the signal's number when
  a signal killed it, 127 when the command cannot start, 68 when no permit is
  granted yet and 69 when the permit is refused. Nothing ran in those three
  cases, except when the message says that the command had started and was
  killed: the permit was lost in between. It then leaves no request nor permit
  behind, except a request named by `--op-key`, whose id it prints, and a permit
  the caller already held (`--permit`, or taken earlier under the same key).
  One given with `--permit` is released when the command cannot start. One of
  an `--op-key` that another call was told of stays held, and when an earlier
  call still waits for the request, it is offered again.
- When the daemon does not answer in time (20 s, or 10 s more than `--wait-ms`),
  `load-lock run` exits 70 after 3 s more at most. It names the request to follow if one is still in the queue,
  or the permit already held for its `--op-key`, says that nothing is left of it, or, still without an answer, that its state is
  unknown, with the `load-lock pending` command that shows it.
- The command may exit with these codes too. A script that must tell them apart
  passes `--status-file <file>`: `load-lock run` writes there, in JSON,
  `{"started": true}` once the command runs, with `tracked: false` until the daemon has answered to its start, a `warning`
  when it does not fit beside the other jobs (see "The auto mode"), and its `exitCode` as soon as it has
  ended, its background processes still running or not, and when it refuses the command
  `{"started": false, "code": "...", "message": "..."}`, the message being the
  one on stderr, where a signal may print none. `started` is `true` beside a `code` when the command had started
  and was killed. The codes are `usage`, `cannot_start`, `busy` (nothing is left
  in the queue), `queued`, `paused`, `interrupted` (a signal came first), and
  those of the daemon: `stale_token` and `wrong_state` for a permit that is gone
  or already in use, `wrong_state` also for an `--op-key` whose turn is not one for this command and stays held or offered, `unavailable`, `invalid`, `not_found`, `internal`... An empty
  file means that the run was killed before it could tell. A file that cannot be
  written is refused, exit 64.
- With `--capture` beside `--status-file`, the output of the command goes to a
  file of `<state dir>/jobs`, so that the command needs no reader and goes on when
  the caller of `load-lock run` dies. The status file names it as `outputFile`,
  beside `pid`, the process group that writes there. The caller reads it, then
  removes it once nothing of that group runs; one that it leaves is removed after
  a day, by a later job. Without an `outputFile`, no file could be made and the output
  is passed on as usual. The messages of `load-lock run` itself stay on its stderr.
- When the final release of `load-lock run` fails (daemon restarting), it warns
  on stderr and keeps the command's exit code; the sweep releases the permit.
- A claimed-but-never-started permit is reclaimed after the start deadline.
- An untracked (`mark_started`) permit lives under a heartbeat lease; if the
  owning agent (MCP server / plugin / CLI heartbeat) disappears, it is
  reclaimed after the lease. Residual risk of overlap with an unobserved
  surviving process is documented — use `attach_pid`/`run_with_permit`
  whenever possible for real guarantees.
- After a daemon restart, `journal.json` reconciles held permits against
  actual process liveness (dead ⇒ released, alive ⇒ kept with same tokens).
  Queued and offered requests are re-queued with the same request ids, and
  paused ones stay paused; offer tokens do not survive.
- A request paused for 1 hour is cancelled, and its op key is free again. The
  requests that a session waits for are cancelled earlier when it ends, where
  the harness tells: Claude Code (`SessionEnd` hook), OpenCode (session
  deleted), Hermes (`on_session_finalize`, which cron runs and some subagents
  never get). In OpenCode and Hermes, that includes those it made under another
  `agent_id`, unless another session acquired or rejoined them too. Nothing is
  known of what was acquired before a restart of the daemon or of the harness:
  such a request stays, as those of the other harnesses. Held permits are left to the rules above.

## Troubleshooting

| Symptom | Check / fix |
| --- | --- |
| Tools hang | `load-lock doctor`. Daemon down? It auto-spawns; if the socket file is stale it is detected and replaced automatically. |
| `did not come up within 10s`, and `daemon.log`, which the message names, says `not started on <socket>` | A daemon already serves this state dir on another socket: one state dir has one daemon. Use its socket, or give the other daemon a state dir of its own (`LOAD_LOCK_STATE_DIR`). |
| `offer_expired` on claim or decline | Claim window elapsed (default 30s), or the offer was declined: the message says which, and where the request is now. When paused: `rejoin` it and claim promptly. Consider a longer `--offer-timeout-ms`. |
| Agent got "undefined" wakeup / no offer | Hooks deliver the offers of their session; compare the `agentId` of the request in `load-lock status` with the one of the session (see "Session identity" in COMPATIBILITY). A request acquired under another `--agent` / `agent_id` wakes nobody, except in OpenCode, where the plugin wakes the session that called `acquire` or `rejoin` for it. |
| `denied`: request belongs to another agent | `claim`, `cancel` and `rejoin` act on your own requests. Yours, acquired under another id: pass it as `--agent` (CLI) or `agent_id` (MCP, OpenCode, Hermes). Someone else's, to clean up: `load-lock cancel --id <request-id> --admin`. |
| `pool "…" was not configured but had a held permit` in `warnings` | The pool was lost with `config.json`. It is back with capacity 0: set its capacity again, or remove it once it is empty. |
| Capacity seems stuck | `status` + `recover list`: look for untracked leases (`[untracked, leased]`), long holds, or dead holders awaiting sweep (runs every 5s). Use `force-release` with the printed request id. |
| Codex hooks never fire | Run `/hooks` in Codex and trust the load-lock entries; check `[features] hooks` is not disabled. |
| Settings are back to defaults, or permits vanished after a restart | A state file was damaged. `load-lock status` and `load-lock doctor` name it (`warnings`), `daemon.log` in the state dir keeps the trace. A `journal.json` with entries the daemon had to leave out is copied to `journal.json.corrupt`. Repair `config.json.corrupt`, stop the daemon, put it back as `config.json`; or set the values again with `load-lock configure`. |
| `status` warns that `journal.json` cannot be written | Disk full or state dir not writable. Permits still work, but a daemon that stops cannot start again until the state dir can be written, and restores the last journal written. The warning goes at the first write that succeeds. |
| Claude Code doesn't wake when idle | The async `await-offer` hook must be in `~/.claude/settings.json` under `SessionStart`, `PostToolUse` and `Stop`, with `async: true, asyncRewake: true` — `load-lock setup` lists the hooks, `load-lock setup --yes` adds those missing. It also stops waiting after 4 hours: see [Claude Code idle wakeup](#claude-code-idle-wakeup). |
| Config change lost | Configuration is CAS-versioned: fetch `get_config`, retry with the fresh `version` on `version_conflict`. |
| After OS reboot | Nothing to do: state dir persists config; daemon respawns on first use; journal reconciliation releases permits whose processes died. |

## Containers / WSL2

### Docker — verified

Verified 2026-10-16 with Docker Engine 29.1.3 on Linux (amd64) and
`node:24-bookworm-slim`, running load-lock 0.1.2 installed from the packed
tarball (`npm pack`, then `npm install -g --omit=dev <tgz>` inside the
container). Two runs, both in containers started with `--cpus=1.5
--memory=2g`:

- a sanity-check container (`load-lock doctor`, `load-lock inspect`,
  auto-spawn proof, `attach-pid` round trip), and
- the full `demo/demo.sh` (which needs bash + git + node; the slim image
  needs `apt-get install -y git` first).

**Cgroup v2 quota detection.** `load-lock inspect` inside the constrained
container reported the *container* limits, not the host's:

```json
"cpu": { "logicalCores": 2, "cgroupVersion": "v2", "cgroupCpuQuota": 150000,
         "cgroupCpuPeriod": 100000, "effectiveCores": 1 },
"memory": { "totalBytes": 8195100672, "cgroupMemoryLimitBytes": 2147483648,
            "effectiveLimitBytes": 2147483648 }
```

`/sys/fs/cgroup/cpu.max` reads `150000 100000` inside the container; the 2
logical cores are still visible (`os.cpus()`/`nproc` are not namespaced),
but `effectiveCores` is 1 (floor of the 1.5-CPU quota) and
`effectiveLimitBytes` is exactly the 2 GiB `--memory=2g` limit while
`totalBytes` shows the ~8 GiB host view. Pressure and the inspect
suggestion therefore scale to the container, not the host — exactly the
"don't assume the host's cores" behavior the inspect output promises.

**Auto-spawn + default state dir.** With no `LOAD_LOCK_*` environment
variables set, the first CLI call auto-spawned the daemon on the
container-default `~/.local/state/load-lock` (state dir contained
`daemon.json`, `daemon.sock`, `journal.json`; `service status` reported
`pid 35, protocol v1, config version 1`). No special env or volumes
needed.

**Process tracking.** `/proc`-based tracking works unchanged in the
container: `attach-pid` recorded the target with its
`/proc/<pid>/stat` start time (`pidStartTime`), `recover list` reported
`tracked process (pid 3367) is running`, and after the process was killed
the daemon's 5s sweep auto-released the permit (`pool "heavy": 0/1 in
use`). `run_with_permit` and journal reconciliation use the same mechanism.

**demo.sh.** The scripted three-agent demo ran to completion (exit 0)
inside the same plain node:24 container. Its inventory line reflected
container limits — `cpu: 2 logical / 1 effective (v2)`, `memory: 7.6 GiB
total / 2.0 GiB effective limit` — and the full flow played out: A
granted, B and C queued, strict FIFO hand-off, C's offer expired →
`paused` (not recycled), explicit `rejoin` → claim → run → release; 21
events.

Limitations observed (all inherent to containers, not load-lock bugs):

- `/proc/loadavg` and CPU inventory are not namespaced: `loadPerEffectiveCore`
  reflects host load (the CPU pressure does not, where `cpu.pressure` can be
  read or with `--cpuset-cpus`), and `nproc` ignores the quota of `--cpus`, while it follows
  `--cpuset-cpus`. `effectiveCores`, the lower of the two, is the honest number to
  reason with.
- State dir is per-container: with `docker run --rm` the daemon, config
  history and journal vanish with the container; the next use just
  respawns with defaults (fine for ephemeral CI containers; volume-mount
  `~/.local/state/load-lock` if you want persistence).

The setup above gives the container its *own* daemon. To make a container
a thin client of the **host's** daemon instead (bridged socket +
`LOAD_LOCK_NO_SPAWN`), see the [Sandboxes](#sandboxes) section below.

Reproduce from a checkout (needs `dist/` built; tarball from `npm pack`):

```sh
npm ci && npm run build && npm pack --pack-destination /tmp
docker run --rm --cpus=1.5 --memory=2g \
  -v "$PWD":/src:ro -v /tmp:/pkg:ro \
  node:24 bash -c '
    cp -a /src /work && cd /work
    apt-get update -qq && apt-get install -y -qq git
    npm install -g --omit=dev /pkg/aron98-load-lock-<version>.tgz
    load-lock doctor && load-lock inspect
    bash demo/demo.sh'
```

### WSL2 — procedure (NOT verified here)

**No WSL2 environment was available on the verification machine** (the
Docker results above were produced on a plain Linux VM). Nothing in this
subsection has been executed by us; it is a ready-to-run procedure with
*expected* outcomes, to be verified and recorded by someone with a WSL2
setup.

1. Use a WSL2 distro with Node 20+ (e.g. Ubuntu 24.04). Check the cgroup
   layout inside the distro:

   ```sh
   stat -fc %T /sys/fs/cgroup      # expect cgroup2fs (cgroup v2)
   cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.max
   ```

2. Run load-lock on the distro itself (not in Docker):

   ```sh
   load-lock doctor && load-lock inspect
   ```

   Expected: WSL2 presents a full VM, so `inspect` reports the *WSL VM's*
   resources, not the Windows host's. `.wslconfig` caps (`memory=`,
   `processors=`) are enforced by the VM itself (vCPU count / VM RAM), not
   via cgroup quotas — so `cgroupVersion` should read `v2` on a
   systemd-enabled distro, `cgroupCpuQuota` typically `null` (`max`), and
   `effectiveCores` = the `.wslconfig` `processors=` value with
   `memory.totalBytes`/`effectiveLimitBytes` ≈ the `memory=` cap. If the
   distro runs without systemd the cgroup controllers may not be mounted;
   expect `cgroupVersion` to degrade to `none` and the raw VM numbers to be
   reported — either way, no host overstating.

3. With Docker inside WSL2 (docker-ce in the distro, or Docker Desktop's
   WSL2 backend), re-run the constrained-container check from the verified
   Docker procedure above. Expected: containers get their own nested
   cgroup, so `inspect` should report the container quota exactly as in the
   verified results above, regardless of the extra nesting level.

4. Run `demo/demo.sh` in the distro (needs bash, git, node) and in a plain
   `node:24` container under WSL2's Docker.

Caveats to watch for (unverified expectations):

- Nested cgroups (Docker Desktop's WSL2 backend adds a level) must not mask
  the container's own `cpu.max`/`memory.max` — that's what `inspect` reads.
- `/proc/loadavg` reflects the WSL VM, not Windows.
- Keep the state dir on the Linux filesystem (`~/.local/state/load-lock`),
  not on `/mnt/c` (drvfs/9p is slow and lock semantics differ).

## Sandboxes

Sandboxed agents (bubblewrap/omac, Docker, macOS seatbelt, WSL2) face one
core problem: the budget belongs on the *host*, but a sandbox that cannot
see the host's daemon will happily auto-spawn its own useless local daemon
and fragment the budget. The recipes below all use the same two mechanisms:

1. **Bridge the host daemon's sandbox socket into the sandbox.** The daemon
   listens on `<state dir>/sandbox/daemon.sock`, an AF_UNIX *path* socket
   alone in its directory. Path sockets are scoped by the **mount**
   namespace, not the network namespace — so a bind mount of that directory
   survives `--unshare-net` (bubblewrap), and only needs the right
   filesystem mapping/allow rules elsewhere. Point the sandboxed client at
   the bridged path with `LOAD_LOCK_SOCKET` (automatic inside omac).
2. **Run the client in client-only mode** so it can never auto-spawn a
   daemon inside the sandbox (see below).

**Grant the `sandbox` directory, never the state dir itself.** The files next
to the main socket (`config.json`, `daemon.json`, `runtimes.json`,
`journal.json`, `learnt.json`) are for the host only.

**If you set a sandbox up from an earlier version of these recipes, apply it
again.** Setups that grant the whole state dir keep working through
`<state dir>/daemon.sock`, but give the sandbox more than it needs. Restart the
host daemon on the upgraded version (`load-lock service restart`), then change
the mount as below, or re-run `load-lock install --harness omac`, which replaces
the wide grant (`load-lock setup` flags it). Then, with the sandboxes on the
wide grant closed, let the daemon list its known copies afresh:

```sh
load-lock service stop
rm ~/.local/state/load-lock/runtimes.json
load-lock service start
```

A third mechanism matters once the client is inside a PID namespace:
**lease-mode (untracked) permits**, because the host daemon cannot
`kill(pid, 0)` a sandbox pid it cannot see (lifecycle below).

### Client-only mode: `LOAD_LOCK_NO_SPAWN`

Set `LOAD_LOCK_NO_SPAWN=1` (any non-empty value except `0`) and the shared
client will never spawn a daemon, no matter which adapter asks:
`ensureDaemon` refuses before creating anything, and `connect` fails loudly
instead of falling back to a spawn. The error is actionable and points
here:

```
load-lock: load-lock daemon is not reachable at /run/load-lock/daemon.sock
and auto-spawn is disabled (LOAD_LOCK_NO_SPAWN is set): this client is
client-only and started no daemon. Run the daemon on the host machine
(e.g. load-lock service start) and bridge its sandbox socket directory
(<state dir>/sandbox) into this sandbox,
then point LOAD_LOCK_SOCKET at the bridged path — see the "Sandboxes"
section of docs/OPERATIONS.md for per-sandbox recipes (bubblewrap/omac,
Docker, seatbelt, WSL2). To allow spawning a daemon here instead, set
LOAD_LOCK_NO_SPAWN=0. (code: unavailable)
```

The CLI exits with code 70 for this failure (unavailable transport), 69 from
`doctor` and `service status`. A session start and the dashboards show the same
message. The MCP
server stays up and lists its tools: each tool call that needs the daemon
returns this error until the daemon is reachable.

**Inside omac it is automatic** (issue #109, load-lock >= 1.7.3): omac's
sandbox profile can only *allow* environment variables, not *set* them, so
the client detects omac itself. When `OMAC_FACADE_TOKEN` or `OMAC_SOCKET`
is non-empty, client-only mode is on even without `LOAD_LOCK_NO_SPAWN`, and
the error says why (`auto-spawn is disabled (running inside an omac
sandbox: OMAC_FACADE_TOKEN is set)`). `LOAD_LOCK_NO_SPAWN=0` is the explicit
override and re-enables spawning in both cases. See the omac section below
for why these two variables mark the sandbox but not a sidecar.

The daemon is started, stopped and restarted **on the host**: from a sandbox,
`service stop` and `service restart` refuse and signal nothing, and with an
older daemon `doctor` sends you to the host.

Use this mode inside every sandbox: it turns "mysteriously isolated budget"
into a loud, documented failure, and it is what the tests in
`src/test/sandbox.test.ts` enforce (no state dir is ever created, and the
error names the docs).

### Label prefixes: identifying sandboxed holders

Sandboxed clients can prefix their holder labels so the dashboard shows
*where* a permit came from, e.g. `omac:issue-42 build`. Three equivalent
entry points, all composing `prefix:label` (or `prefix:<agentId>` when no
label was given) daemon-side:

- `LOAD_LOCK_LABEL_PREFIX` env var — the shared client injects it into
  every `acquire` request (including CLI, MCP, plugin and hook paths)
  unless a request already carries an explicit prefix. This is the natural
  place for a sandbox wrapper (omac profile, Docker `-e`, bwrap
  `--setenv`) to tag everything an agent does inside it.
- CLI: `--label-prefix` on `acquire` and `run`.
- MCP, OpenCode: the `label_prefix` input on the `acquire` tool; the RPC field is
  `labelPrefix` (see `docs/ADAPTERS.md`).

A present-but-empty prefix is rejected (`labelPrefix must be a non-empty
string`); prefixes are trimmed.

### Cross-PID-namespace permits: the lease-mode lifecycle

With `--unshare-pid` (bubblewrap) or default Docker containers, the host
daemon cannot see the sandboxed client's pid — verified live below: inside
the sandbox `kill -0 <host-daemon-pid>` fails with "No such process" while
the daemon is plainly running. That makes **tracked** permits
(`start_job` / `attach_pid`, liveness via `kill(pid, 0)` +
`/proc/<pid>/stat`) meaningless across PID namespaces. Worse, calling
`attach_pid` from *inside* the sandbox passes a pid that is invisible or
reused on the host; the daemon's liveness check fails immediately and the
permit is auto-released. Only use tracked mode when the host sees the same
pid you do (host-run jobs, or containers started with `--pid=host`).

**Lease mode** is the cross-namespace lifecycle:

1. `acquire` → permit granted (holder label visible in the dashboard).
2. `mark_started` → permit moves to `running_untracked` with a lease
   deadline of `now + untrackedLeaseMs` (default 15 minutes,
   configurable — see Configuration). No host-side pid is recorded.
3. **Heartbeats renew the lease.** Heartbeat sources: an MCP server
   process heartbeats every 30s for its own agent and for every other
   `agent_id` it acquired, claimed or marked a permit as, until its stdin
   ends; the OpenCode plugin heartbeats every 30s for each session that called
   load-lock, and for every other agent it acquired, claimed or marked a permit
   as, until that session is deleted; the Hermes plugin every 15s for each
   session that called load-lock in the last 15 minutes, and for the owner of
   each permit marked as started in it (or, before a restart of Hermes, by the
   session itself), until the permit's release or the end
   of the session (Hermes's `on_session_finalize`), for 4 hours at most after
   the last load-lock call of the session. The CLI has **no** automatic
   heartbeat — for a CLI-held
   untracked permit the lease is a hard ceiling, so finish within
   `untrackedLeaseMs` or release promptly. A heartbeat never starts a daemon,
   `load-lock heartbeat` included.
4. `release` → capacity freed immediately, whatever remains on the lease.
5. **Lease expiry:** if no heartbeat arrives before the deadline, the
   daemon reclaims the permit and admits queued waiters, journaling
   `untracked lease expired: no heartbeat from the owning agent`. After a
   daemon restart, `restore` grants surviving untracked permits a *fresh*
   lease window from restore time.

The same trap catches `load-lock run` / `run_with_permit`: those helpers
use *tracked* mode (`start_job` with the spawned job's pid). Run from
inside a PID-namespace sandbox, the pid is invisible to the host daemon,
whose liveness sweep then auto-releases the permit while the job is still
running. Inside sandboxes the recipe is therefore always:
`acquire` → `mark_started` (+ heartbeats where the harness provides them)
→ explicit `release` — never `run`, `attach-pid`, or `start-job` from the
sandboxed side (`attach-pid` without `--pid` refuses there, as the daemon does not see its
shell). Save `run` for host-side invocations where the daemon sees
the job's pid.

Tradeoff (deliberate, and the `recover list` output says so): an untracked
permit whose owner is alive but silent is reclaimed after the lease, so
overlap with an unobserved survivor is possible — e.g. two builds may run
concurrently for up to `untrackedLeaseMs` after a sandbox stopped
heartbeating. That is the price of not being able to see pids across
namespaces; keep heartbeating (or release promptly) and size
`untrackedLeaseMs` accordingly.

### bubblewrap — live-verified

Verified 2026-10-20 with bubblewrap 0.6.1 on Linux 6.8.0-138-generic,
Node v22.23.2, load-lock 1.1.0, with the whole state dir bound; the mounts
below were verified 2026-12-24 with bubblewrap 0.11.1 on Linux 7.0.0-48-generic,
Node v26.15.1, and `src/test/sandbox.test.ts` runs them wherever `bwrap` is
usable. The daemon ran on the *host* in an isolated state dir; every client
call below ran inside the sandbox and reached the **host** daemon.

1. Start the daemon on the host (here in a temp state dir; for real use
   `STATE=~/.local/state/load-lock`):

   ```sh
   STATE=/tmp/ll-bwrap
   LOAD_LOCK_STATE_DIR=$STATE node dist/cli/main.js service start
   ```

   The sandbox socket appears at `$STATE/sandbox/daemon.sock`: connecting
   needs *write* on the socket inode, so a sandbox running as the same user
   can talk to it.

2. Run the CLI inside the sandbox. The state dir is masked by an empty
   tmpfs, then its `sandbox` directory alone is bound back, and
   `LOAD_LOCK_SOCKET` points at the socket in it. Bind the **directory**, not
   the socket file — the socket inode is replaced when the daemon restarts,
   so a file-only bind goes stale, while the directory bind follows the new
   socket automatically:

   ```sh
   bwrap --ro-bind / / --dev /dev --proc /proc --unshare-net --unshare-pid \
     --bind "$PWD" "$PWD" \
     --tmpfs "$STATE" --bind "$STATE/sandbox" "$STATE/sandbox" \
     --setenv LOAD_LOCK_SOCKET "$STATE/sandbox/daemon.sock" \
     --setenv LOAD_LOCK_NO_SPAWN 1 \
     --setenv LOAD_LOCK_LABEL_PREFIX bwrap \
     node dist/cli/main.js status --json
   ```

   Add the other writable binds your agent needs, but keep the `--tmpfs` /
   `--bind` pair on the state dir **after** them: bwrap applies mounts in
   order.

   Observed: `status --json` answered by the *host* daemon — same pid as
   the host's `service status`. `ls -A "$STATE"` inside shows `sandbox` only,
   and the host's `config.json`, `daemon.json` and `runtimes.json` are neither
   readable nor writable. After `service restart` on the host, a running
   sandbox reaches the new daemon through the same bind. `--unshare-net` does
   not interfere: the path socket is reached through the mount namespace.

3. PID-namespace proof: inside the same sandbox,
   `kill -0 <host daemon pid>` → `No such process` — that pid is
   invisible to the sandbox, confirming the client crossed namespaces via
   the filesystem, and that lease mode (not tracked mode) is required for
   long holds (below).

4. Full permit round trip from inside the sandbox:

   ```sh
   # acquire (env LOAD_LOCK_LABEL_PREFIX=bwrap was set by bwrap):
   node dist/cli/main.js acquire --op-key bwrap-check \
     --reason "issue-29 live verification build" --label "issue-29 build"
   # → permit prm_… ; entry.agentLabel = "bwrap:issue-29 build"

   node dist/cli/main.js mark-started --permit prm_…
   # → running_untracked (lease 900s)

   node dist/cli/main.js release --permit prm_…
   # → host pool "heavy": 0/1
   ```

   Host-side `status` while the permit was held:

   ```
   pool "heavy": 1/1 in use
   held: bwrap:issue-29 build — issue-29 live verification build (5s) [untracked, leased]
   ```

   and `recover list` reported `[running_untracked] bwrap:issue-29 build`
   with `heartbeat lease 895s remaining — reclaimed when the owning agent
   stops heartbeating (overlap with an unobserved survivor is possible;
   see docs)`. Five events on the host journal: `daemon_started`,
   `daemon_recovered`, `granted bwrap:issue-29 build`, `started`,
   `released`.

Caveats observed (verified):

- `bwrap` creates missing bind destinations by mkdir-ing them, so
  `--bind "$STATE/sandbox" /run/load-lock` fails with
  `bwrap: Can't mkdir /run/load-lock: Read-only file system` (or
  `Permission denied` when `/` is bound writable: `/run` is root-owned). Either bind at an existing path (as above), pre-create the
  destination, or pick a parent you can write to.
- Client-only mode matters: with `LOAD_LOCK_NO_SPAWN=1` unset, a sandbox
  whose bind/env was misconfigured would silently spawn its own daemon
  inside the sandbox and split the budget. The tests in
  `src/test/sandbox.test.ts` pin the loud failure instead.

### omac — live-verified

Verified 2026-10-20 against **omac 0.11.0** (extracted package binary, no
root needed) on Linux, driving the load-lock CLI from the v1.2.0 worktree
build end-to-end from inside `omac sandbox run`. omac wraps bubblewrap +
Landlock on Linux (seatbelt on macOS with the same env-stripping) and
**strips the harness environment**, allowing through only variables
listed in the user-global sandbox profile —
`~/.config/omac/sandbox-profiles/default.json`. The profile is the whole
recipe, and `load-lock install --harness omac` writes it for you
(merge-only; idempotent; `load-lock uninstall --harness omac` removes
the entries an install of any copy added):

```json
{
  "filesystem": {
    "allow_unix_dir": ["<load-lock state dir>/sandbox"],
    "read": ["<installed package tree>"]
  },
  "environment": { "allow_vars": ["LOAD_LOCK_*"] }
}
```

- `filesystem.allow_unix_dir` += `<state dir>/sandbox`: AF_UNIX connect to
  the sandbox socket, plus read/write on the directory that holds it and
  nothing else — this is the sandbox→host bridge (omac has no separate
  "bind" step; the grant is the bridge). Clients that see omac's markers use
  this socket without any variable set. A grant on the whole state dir is
  replaced when the installer runs again.
- `environment.allow_vars` += `"LOAD_LOCK_*"` — one trailing-`*` prefix
  entry (verified: omac 0.11.0 accepts prefix patterns) covering every
  load-lock variable (`LOAD_LOCK_SOCKET`, `LOAD_LOCK_NO_SPAWN`,
  `LOAD_LOCK_LABEL_PREFIX`, …).
- `filesystem.read` += the installed package tree — **only when
  load-lock lives outside an already-granted workdir** (see gotcha 1). It
  replaces the grants of copies that are gone: absolute paths that end in
  `node_modules/@aron98/load-lock`. The grant of another copy that still exists
  stays, as a harness may run it. `uninstall` removes the grants of every copy
  (those paths, and the directories whose `package.json` has that name), and only
  reports any other granted path that no longer exists. A grant on a git
  checkout of load-lock is the user's: both keep it. A checkout is a directory
  that holds a `.git`, or sits below one with no `node_modules` in between: a
  global install under `~/.nvm` or Homebrew's prefix, often git clones
  themselves, is not one and gets the grant. `setup` plans an install when the
  running copy needs this grant and the profile does not have it. Run from the
  npx or opencode cache, it only asks for a global install, and only when every
  copy granted is gone.

**What was verified, and what was not.** The omac runs recorded below (0.11.0
and 0.14.0) used a grant on the whole state dir and the main socket. The grant
on `<state dir>/sandbox` is covered by the installer's contract tests, and the
socket itself by the bubblewrap run above; it has not been run under omac yet.

The procedure (run it with a throwaway `HOME` unless you want the grants in
your real profile):

```sh
# 0. scratch dirs + a current daemon built from the v1.2.0+ tree.
#    GOTCHA 2: the machine's real daemon was still v1.1.0 — a daemon
#    started before v1.2.0 silently strips the unknown labelPrefix field
#    (zod), so prefixed labels disappear without any error. Upgrade and
#    restart: load-lock service stop && load-lock service start (at
#    verification time there was no `service restart` subcommand; it exists
#    since issue #38 and is the shorter spelling today). This verification
#    deliberately used its own daemon on a temp state dir.
LOAD_LOCK_STATE_DIR=/tmp/ll-32-test node dist/cli/main.js service start

# 1. install the grants (merge-only; prints exactly what it merged)
HOME=/tmp/ll-32-home LOAD_LOCK_STATE_DIR=/tmp/ll-32-test \
  node dist/cli/main.js install --harness omac

# 2. omac's strict parser accepts the profile (unknown fields are errors)
HOME=/tmp/ll-32-home omac sandbox run -- true    # exit 0, no ERROR lines

# 3. sandboxed client -> host daemon round-trip.
#    NOTE: standalone `omac sandbox run` starts at cwd "/" and grants NO
#    workdir by default — `--workdir-access read` binds the invocation
#    dir read-only, modeling what a real omac agent session gets for its
#    project workdir (which is why a repo checkout needs no read grant).
#    The env values are set inside the sandboxed command with `env`
#    (`-- env VAR=... node ...`); with the LOAD_LOCK_* allow_vars entry
#    in place they could equally be inherited from the outer shell.
HOME=/tmp/ll-32-home omac sandbox run --workdir-access read -- \
  env LOAD_LOCK_SOCKET=/tmp/ll-32-test/sandbox/daemon.sock LOAD_LOCK_NO_SPAWN=1 \
      LOAD_LOCK_LABEL_PREFIX=omac \
  node dist/cli/main.js acquire --op-key issue-32-live \
    --reason "issue-32 live verification build" --label "issue-32 build" --json
# -> permit prm_…; host status shows:
#    held: omac:issue-32 build — issue-32 live verification build [claimed, awaiting start]

# 4. host-side release (or any later step from inside the sandbox):
# -> releasedNow: true
node dist/cli/main.js release --permit prm_…
```

Also verified live:

- **`LOAD_LOCK_NO_SPAWN=1` error contract**: with the client pointed at a
  missing socket inside the sandbox, the CLI exits **70** with the loud
  "not reachable and auto-spawn is disabled … bridge its socket into this
  sandbox" error instead of silently spawning a sandbox-local daemon.
- **Lease-mode lifecycle across the PID namespace** (same as the
  bubblewrap case): `acquire` → `mark-started` (held, lease 900s) →
  `release` (`releasedNow: true`), all issued from inside the sandbox;
  long holds need lease mode because the host daemon pid is invisible to
  the sandbox.
- **Install/uninstall round-trips against the real omac**: a populated
  user profile (workdir/network/environment entries) survives install
  byte-faithfully with our grants appended, omac's strict parser accepts
  the merged file, and uninstall leaves the user entries intact; a
  from-scratch profile is removed entirely on uninstall (with the omac
  config tree pruned) and omac keeps running on its defaults.

The two gotchas that shaped the installer:

1. **A global install needs a read grant for the package tree, not just
   the bin dir.** omac's builtin grants cover `~/.bun/bin`, but the
   launcher resolves the dist tree under
   `~/.bun/install/global/node_modules/@aron98/load-lock/dist/…` —
   ungranted, the CLI dies with `Cannot find module …` (exit 1) before
   ever reaching the socket. Proven live both ways: the sandboxed CLI
   from a global-style tree failed with exactly that error before the
   grant, and completed the full acquire→mark-started→release round-trip
   after `filesystem.read` covered the tree. A repo checkout needs no
   read grant (the agent session's workdir already covers it) and the
   installer says so honestly in its output.
2. **Label prefixes need a current daemon on the host.** A daemon
   started before v1.2.0 strips the unknown `labelPrefix` field silently
   (zod); the dashboard shows the bare label with no error anywhere.
   `load-lock service restart` after upgrading.

What the 0.11.0 run did NOT verify: omac's macOS seatbelt path and
`omac start` driving the sandbox — both are covered by the 0.14.0 run
below. The installer's contract tests cover the merge/uninstall edge cases
(`src/test/install.test.ts`).

#### Client-only by default inside omac (issue #109)

omac profiles cannot set variables, so `LOAD_LOCK_NO_SPAWN=1` used to work
only when exported in the shell that launched omac (where it also affected
host-side clients). If the host daemon was down when a sandboxed agent
first connected, the client spawned a sandbox-local daemon into the shared
state dir. The client now treats omac's sandbox markers like
`LOAD_LOCK_NO_SPAWN=1`. The markers were chosen from omac's source
(v0.14.0, tag `b1f7294`):

- **Set for the sandboxed process.** `omac start` puts `OMAC_SOCKET` and
  `OMAC_FACADE_TOKEN` into the inner command's env
  (`internal/cli/start.go:902` and `:947`); `omac serve` does the same
  for `opencode serve` (`internal/cli/serve.go:1852`, `:1859`).
  `OMAC_*` is in the always-on env allowlist
  (`internal/sandboxprofile/env.go:89`), so a profile cannot strip them.
- **Not set for a sidecar.** Sidecars run on the host and must keep
  auto-spawning. The supervisor builds a sidecar's env from scratch
  (`internal/supervisor/supervisor.go:279`, `cmd.Env = s.buildEnv(...)`;
  `buildEnv` at `:340-389`): the host passthrough list `PATH HOME USER
  LANG LC_ALL LC_CTYPE TMPDIR` (`internal/config/launcher.go:375`), the
  skill's own `env_passthrough`/config/secrets, and `SIDECAR_PORT`,
  `SIDECAR_SKILL`, `OMAC_WORKDIR`, `OMAC_HARNESS_SKILLS_DIR`. Neither
  marker is among them, and omac never `setenv`s them into its own
  process, so a skill's `env_passthrough` cannot pick them up either.
- **Not set by a bare `omac sandbox run`.** That low-level primitive
  injects no `OMAC_*` variables (it only reads `OMAC_BASE`); agent
  sessions go through `omac start`/`omac serve`. Under a bare
  `omac sandbox run`, set `LOAD_LOCK_NO_SPAWN=1` (or export a marker) as
  before.

`LOAD_LOCK_NO_SPAWN=0` overrides the detection. With the installer's grant a
daemon cannot start from inside the sandbox anyway: the state dir is not
writable there. Only the presence of
a marker is checked; its value (a secret token) is never read or logged.

The same markers select the socket: with no `LOAD_LOCK_SOCKET`, a client
inside omac uses `<state dir>/sandbox/daemon.sock`, and falls back to
`<state dir>/daemon.sock` when that one does not answer (a host daemon older
than the sandbox socket, under a grant on the whole state dir).

#### macOS seatbelt — live-verified with omac 0.14.0

Verified 2026-11-27 on macOS 26.2 (arm64), Homebrew omac 0.14.0
(`/opt/homebrew/bin/omac`), driving the CLI from this repo's build
(`node dist/cli/main.js`, v1.7.2 + this change). Throwaway `HOME` and
`XDG_CONFIG_HOME`, isolated state dir `/tmp/ll109.Auqf/state` (short
`/tmp` path: macOS caps AF_UNIX paths at 104 bytes), host daemon started
directly with `node dist/core/daemon-main.js --state-dir … --socket …`.
This is the record of that run, with the whole state dir granted; today's
installer grants `$T/state/sandbox` instead.

```sh
T=/tmp/ll109.Auqf
export HOME=$T/home XDG_CONFIG_HOME=$T/home/.config \
       LOAD_LOCK_STATE_DIR=$T/state LOAD_LOCK_SOCKET=$T/state/daemon.sock
node dist/cli/main.js install --harness omac
# -> created …/omac/sandbox-profiles/default.json with
#    filesystem.allow_unix_dir [$T/state], environment.allow_vars [LOAD_LOCK_*];
#    filesystem.read skipped (repo checkout)
omac sandbox run -- true      # exit 0: omac's strict parser accepts it
```

Observed:

1. **Host daemon stopped, `omac sandbox run`** (marker exported by hand,
   because a bare `omac sandbox run` sets none; it arrives through the
   `OMAC_*` base allowlist):
   `OMAC_FACADE_TOKEN=live-109 omac sandbox run --workdir-access read --
   node dist/cli/main.js status` → exit **70**, `load-lock daemon is not
   reachable at /tmp/ll109.Auqf/state/daemon.sock and auto-spawn is
   disabled (running inside an omac sandbox: OMAC_FACADE_TOKEN is set):
   …`. The state dir stayed empty and no `daemon-main.js` process
   existed afterwards.
2. **Host daemon running, `omac sandbox run`**: `acquire` from inside the
   sandbox → `granted`, label `omac:issue-109` (`LOAD_LOCK_LABEL_PREFIX`
   passed through `LOAD_LOCK_*`). Host `status` showed `held:
   omac:issue-109 …`. `release --permit prm_…` from inside the sandbox
   → `releasedNow: true`, host back to `0/1`. **The seatbelt sandbox
   reaches the host daemon's socket through the `allow_unix_dir` grant;
   no extra seatbelt rule was needed.** `/tmp` → `/private/tmp` symlink
   resolution needed no special handling.
3. **Real `omac start`, host daemon stopped**: from a scratch workdir,
   with the throwaway profile also granting `filesystem.read` on the
   repo checkout (it was outside the workdir):
   `omac start claude-code --no-audit --ephemeral-cache --inner /bin/sh --
   -c '…'`. Inside, `OMAC_FACADE_TOKEN` and `OMAC_SOCKET` were both set
   with no manual export. `load-lock status` → exit **70** with the same
   omac client-only error, and no daemon was spawned.
4. **Real `omac start`, host daemon running**: acquire → host `status`
   shows `held: omac:issue-109 …` → release `releasedNow: true`, all from
   the inner shell; the host daemon pid in `daemon.json` was unchanged.
5. **Override, real `omac start`, host daemon stopped,
   `LOAD_LOCK_NO_SPAWN=0`**: the client spawned a daemon from inside the
   seatbelt sandbox into the shared state dir. It **kept running after
   the omac session exited** and had to be killed by hand. This is the
   split-budget hazard the default now prevents.

Not verified live: a sidecar's environment (omac's code says the markers
are absent there; see the source citations above). No sidecar was run.

### Docker — socket live-verified

Docker was verified for in-container daemons in the Docker subsection above.
The thin-client shape below was verified 2026-12-24 with Docker Engine 29.10.2 on
Linux: with an `ubuntu:26.04` container and this repo's build and
`node` mounted in, `service status` gave the host daemon's pid both as root and
with `--user`, `ls -A /run/load-lock` showed `daemon.sock` only, and an
`acquire` showed on the host as `held: docker:<label>`. The `npm install` line
was not run.

1. Run the daemon on the host (normal install, default state dir).
2. Run the container as a thin client of the *host* daemon:

   ```sh
   docker run --rm -it \
     -v ~/.local/state/load-lock/sandbox:/run/load-lock \
     -e LOAD_LOCK_SOCKET=/run/load-lock/daemon.sock \
     -e LOAD_LOCK_NO_SPAWN=1 \
     -e LOAD_LOCK_LABEL_PREFIX=docker \
     node:24 bash
   # inside: npm install -g <load-lock tarball> && load-lock status
   ```

   Expected: `load-lock status` reports the *host* daemon's pid and pool
   counts, and holders created inside the container appear on the host
   dashboard as `docker:<label>`.

Notes and caveats:

- Bind the **`sandbox` directory**, not the socket file (the socket inode is
  replaced on daemon restart; the directory bind follows it — same reasoning
  as bubblewrap above), and not the state dir around it.
- Start the daemon before the container: when the source directory is
  missing, Docker creates it owned by root and the daemon cannot use it.
- Connecting to the socket needs *write* on the socket inode, which is `0600`
  in a `0700` directory. Container root gets this via `CAP_DAC_OVERRIDE` when
  no user namespace remapping is in play; run non-root containers with
  `--user "$(id -u):$(id -g)"`. For a container that must run as another user,
  [share the daemon with a group](#sharing-the-daemon-with-a-group) and give
  the container that group (`--group-add`).
- Container pids are not host pids, so — exactly as in the bubblewrap
  case — use `mark_started` + heartbeat lease mode for long holds, never
  `attach_pid`/`start_job` from inside, unless the container runs with
  `--pid=host`.
- The verified caveats from the Docker subsection above still apply from
  the client's point of view (`/proc/loadavg` reflects the host and
  `nproc` ignores the quota; the container's own limits are what `inspect` reports).

### macOS seatbelt — contract-inspected

**No macOS machine was available** for this verification, so this is
contract-inspected against the `sandbox-exec(5)`/seatbelt documentation,
not executed here.

On macOS the sandbox socket is at
`~/.local/state/load-lock/sandbox/daemon.sock`, and connecting to a UDS is
mediated by seatbelt as a *file* operation, not a network one — so a
profile needs read and write access to the socket path, e.g.:

```lisp
(allow file-read-data
  (literal "/Users/you/.local/state/load-lock/sandbox/daemon.sock"))
(allow file-write*
  (literal "/Users/you/.local/state/load-lock/sandbox/daemon.sock"))
```

(no `network-outbound` rules required for the path-socket transport;
`allow network*` forms are not the mechanism a UDS connect goes through
under seatbelt). Since the socket inode is recreated when the daemon
restarts, allow the `sandbox` directory too (never the state dir around it)
if your profile is path-literal strict, or re-generate the profile. Expected outcome
(unverified): with those file rules plus the env vars
(`LOAD_LOCK_SOCKET`, `LOAD_LOCK_NO_SPAWN=1`,
`LOAD_LOCK_LABEL_PREFIX=…`) passed through to the agent, a seatbelt-sandboxed
client talks to the host daemon exactly as in the verified bubblewrap
case. That expectation applies to a hand-written profile. omac's seatbelt
path **is** live-verified: with omac 0.14.0 on macOS, `load-lock install
--harness omac` (its `filesystem.allow_unix_dir` grant) was enough for a
sandboxed acquire/release round-trip against the host daemon, and the
automatic client-only mode refused to spawn when the daemon was stopped.
See "macOS seatbelt — live-verified with omac 0.14.0" above.

### WSL2 — honest state

There is no verified cross-boundary story for WSL2, and we won't pretend
otherwise:

- The Windows transport is a named pipe (`\\.\pipe\load-lock-<user>`); named
  pipes are not reachable from inside a WSL2 distro. A WSL-side Unix
  socket is likewise not reachable from Windows-native processes.
- There is deliberately no TCP transport (a non-goal), so there is no
  loopback bridge to fake one.

The realistic shape: **the WSL2 Linux VM is the host.** Run the daemon
inside the distro (`~/.local/state/load-lock`, normal install — see the
WSL2 procedure subsection above for the unverified-but-expected resource
reporting), and treat Windows-native agents as out of scope for now.
Cross-distro bridging (two distros sharing one daemon, the first one's
`<state dir>/sandbox` bind-mounted through the `/mnt/wsl` shared directory) is an *unverified
expectation*: `/mnt/wsl` is shared across distros, so the same
bind-the-`sandbox`-directory recipe should apply, but nobody has run it — verify
and record before relying on it. Keep the state dir on the Linux
filesystem, not `/mnt/c` (drvfs/9p is slow and lock semantics differ, as
in the WSL2 caveats above).

## macOS / Windows notes

- macOS: no cgroup limits. There is no `/proc`, so process liveness asks
  `ps` (issue #116), as the session-identity ancestor walk does (issue
  #108):
  - **PID-reuse defense:** when a job attaches (`start_job` /
    `attach_pid`), the daemon records the pid's `lstart` (epoch seconds,
    read with `LC_ALL=C`). Later, a different `lstart` for that pid means
    the pid was reused, and the permit is released. `lstart` has 1 s
    resolution, so a pid reused within the same second as the original
    start is not detected (the same limitation class as Linux clock ticks,
    but coarser).
  - **Process-group scan:** a tracked job whose leader exited counts as
    alive while any process in its process group still runs, as on Linux.
  - **Cost:** one `ps -A -o pid=,pgid=,lstart=` per sweep (and per restart
    reconciliation or `diagnose`), shared by all tracked permits — not one
    per pid. About 15 ms on a machine with ~700 processes.
  - **Fallback:** when `ps` fails or prints nothing usable, liveness falls
    back to `kill(pid, 0)`: no reuse defense and no group scan (a
    pgid-only job is then kept as "unknown").
  - Permits journaled without a start time (attached by a daemon before
    #116) are checked for existence only and keep working after an
    upgrade.

  Everything else works; CI runs the full suite on `macos-latest`.

### Windows — procedure (NOT verified here)

**No Windows environment was available on the verification machine** (all
development and testing happened on Linux). The transport adapter is
implemented in `src/shared/transport.ts` and its logic is covered by
`src/test/platform.test.ts` (endpoint resolution, pipe naming, probe,
liveness, and job-tree kill paths, exercised via platform
injection on Linux) — but, the start of jobs aside, nothing in this subsection has been
executed on Windows. It is a ready-to-run procedure with *expected* outcomes, to be
verified and recorded by someone with a Windows setup.

What the adapter does:

- Transport: clients and the daemon talk over the named pipe
  `\\.\pipe\load-lock-<user>` (Node's `net` module accepts pipe paths in
  `connect`/`createServer` natively). No Unix-domain socket is involved.
- State dir: `%LOCALAPPDATA%\load-lock` (falls back to
  `%USERPROFILE%\AppData\Local\load-lock`); `LOAD_LOCK_STATE_DIR` and
  `LOAD_LOCK_SOCKET` overrides still win, as on POSIX.
- Daemon claim: a second daemon probes the pipe before listening and
  exits with "denied" if a live daemon answers (same semantics as the
  POSIX socket claim). Because a named pipe is a kernel object, there is
  no stale-socket file to clean up.
- Jobs: a command runs under a launcher that outlives its caller, whose pid is
  that of the job, with a hidden console. `load-lock run` in a terminal
  shares the console of the terminal instead: Ctrl+C reaches the command.
  This part runs on a real Windows, in the CI.

1. Install Node 20+ on Windows and install the package:

   ```powershell
   npm install -g @aron98/load-lock
   load-lock install --harness <harness>
   load-lock doctor
   ```

   Expected: `doctor` reports the `%LOCALAPPDATA%\load-lock` state dir and
   reaches the daemon over the pipe (it probes by connecting, since a pipe
   is not a filesystem entry).

2. Run two `load-lock acquire` in separate shells, then `load-lock dashboard --once`.

   Expected: the same queue/permit behavior as on Linux — the pipe carries
   the identical NDJSON protocol.

3. Start a permit-tracked job (`run_with_permit` / `load-lock run`), kill
   the job, and confirm the permit auto-releases via the sweep.

4. Run `load-lock service stop`, then any tool call.

   Expected: the daemon exits and the next client auto-spawns a fresh one.

Caveats to watch for (unverified expectations):

- **No PID-reuse defense.** Windows has no `/proc`-style start time, so
  `isProcessAlive` can only use `kill(pid, 0)` semantics. A recycled PID
  could be mistaken for the original job — documented here rather than
  solved (macOS has a `ps`-based defense since #116).
- **No process-group scan.** The process-group scan (`/proc` on Linux,
  `ps` on macOS) does not exist on Windows. Tracked permits release when the main PID dies even if
  child processes survive; job stop/kill uses `taskkill /PID <pid> /T`
  (`/F` for SIGKILL) to take down the tree.
- **One pipe per user.** Pipe names are machine-wide, so the name ends with
  `USERNAME` in lowercase, characters other than `a-z 0-9 . _ -` written as
  their code (`=20=` for a space). Versions up to 1.7.4 use `\\.\pipe\load-lock`:
  a copy of one of them does not see a newer daemon, so upgrade every copy, or
  set `LOAD_LOCK_SOCKET` to the same pipe for all. A daemon of one of them that
  still runs keeps the state dir: a newer one does not start (`daemon.log` says
  why) until `load-lock service restart` from the newer copy stops it.
- `inspect_machine` cgroup detection reads `/sys/fs/cgroup` and will
  degrade gracefully (`cgroupVersion: "none"`), reporting raw host numbers.

## Releasing (maintainers)

Publishing is automated: publishing a GitHub Release runs
`.github/workflows/publish.yml` (npm Trusted Publishing; read its comments
before changing the flow). The release commit itself is manual:

1. Bump `version` in `package.json` (and `package-lock.json`), e.g.
   `npm version 1.6.0 --no-git-tag-version`.
2. Sync every pinned `@aron98/load-lock@<version>` to it:
   `npm run check-pins -- --write` (alias for
   `node scripts/check-pins.mjs --write`), then `npm run check-pins` must
   print `pins ok`. Commit the bump and the pin updates together.
3. `package-lock.json` must be in sync with `package.json` (step 1 does
   that; after any dependency change run `npm install`). It is the only
   lockfile in git: the tarball's `npm-shrinkwrap.json` is regenerated
   from it by the `prepack` script (`node scripts/shrinkwrap.mjs`), so there
   is nothing extra to commit. `npm pack` fails if the lock is stale, and CI
   (`install-from-tarball` job) and the publish workflow fail if the tarball's
   shrinkwrap is missing, differs from one derived from the committed lock, or
   lists a package that no production dependency reaches. Pack with npm 10/11
   (Node 20–26); npm 12 leaves the shrinkwrap out of the tarball.
4. Merge, then publish a GitHub Release tagged `v<version>`. The `verify` job
   checks that the tag names the version of `package.json`, audits the
   production dependencies (high and critical advisories fail it), runs the full suite on the tagged commit, packs and checks the tarball; the
   `publish` job then publishes that very file, and is the only one to hold the
   npm credentials (`id-token`). When `verify` fails nothing is published: re-run
   it if the failure was a passing one, else fix and release a new version.

**Dependency security fixes need a release.** Since #103 the published
tarball ships an `npm-shrinkwrap.json`, so `npm i -g`, `npx` and OpenCode's
plugin install of a given load-lock version get exactly the tree it was
tested with (with npm 10/11; see
[COMPATIBILITY.md](COMPATIBILITY.md#locked-dependency-tree-npm-shrinkwrapjson)
for where it is not honoured). A fix in a transitive dependency no longer
reaches users by itself: update `package-lock.json` (`npm update <dep>` /
`npm audit fix`) and cut a load-lock release. The `Audit` workflow tells when one
is due: every week it runs `npm audit --omit=dev` on the tree of the latest
published version (`published` job) and on the default branch's lockfile
(`lockfile` job), and fails on an advisory of any severity. `published` alone
failing means that the fix is merged and waits for a release. GitHub turns
scheduled workflows off in a public repository after 60 days without activity,
and leaves them off in a fork: turn it on again in the Actions tab, or run
`npm audit --omit=dev` by hand. Advisories on devDependencies, `@opencode/plugin`
and its tree included, never reach users. An update may also raise a package's
Node floor above ours, which `src/test/runtime-deps.test.ts` refuses:
`@hono/node-server` is held at 2.1.x because 2.2.0 needs Node 22.12.

**GitHub Actions are pinned by commit**, with the release in a comment, and
`src/test/workflows.test.ts` refuses a tag. Dependabot proposes their updates
every week (`.github/dependabot.yml`); npm packages are updated by hand.

Pinned files (the skill's npx fallback, ACE `ace/mcp/mcp.json` and
`ace/opencode/package.json`, the Claude Code plugin's `plugin.json` and
launcher) are declared in the
`PINNED` list at the top of `scripts/check-pins.mjs`; add an entry whenever
a new artifact pins a version. CI (`pins` job in `ci.yml`) fails on any
pin that differs from `package.json`, on a declared file that is missing,
and on a declared file that no longer contains a pin.
