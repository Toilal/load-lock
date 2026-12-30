# load-lock-plugin (Claude Code)

The Claude Code plugin for [load-lock](https://github.com/aron98/load-lock),
a machine-wide heavy-work budget shared by parallel coding agents.

```text
/plugin marketplace add aron98/load-lock
/plugin install load-lock-plugin@load-lock
```

It provides:

- the load-lock MCP server, so the tools are named
  `mcp__plugin_load-lock-plugin_load-lock__<tool>` (for example `acquire`,
  `claim`, `agent_guide`);
- a `SessionStart` hook that injects the policy brief at startup and again
  after compaction;
- a `PreToolUse` hook that keeps a heavy shell command from starting without a
  permit, and tells the agent how to get one
  (`load-lock configure --heavy-commands remind|off` changes that);
- a `Stop` hook and an async `await-offer` watcher (`asyncRewake`, for up
  to 4 hours) that wake the session when capacity is offered to it;
- a `PostToolUse` hook that shows you, when a request is queued, its place and
  when it should start: `load-lock: queued #2, starts in ~6m`;
- a `SessionEnd` hook that cancels the requests the session still waits for;
  permits it holds are kept.

Agents are told to start heavy work with the `Bash` tool, as
`load-lock attach-pid --permit <permit-token> && <command>`, so that your permission
rules apply to the command. Allow the first part once, with
`Bash(load-lock attach-pid:*)`. This needs `load-lock` on the PATH, at least as recent as the
copy that the plugin runs, and Linux or macOS; else they are told to use `run_with_permit`, which your rules on
`Bash` do not see.

The plugin has no skill. Install the `load-lock` skill separately if you
want it; the full guide is also available through the `agent_guide` tool.

## Runtime

The plugin ships no compiled code. `scripts/load-lock.mjs` (dependency-free)
runs `load-lock` from PATH when it is at least the plugin's version, else a
runtime copy known to the local daemon, else
`npx --yes --package=@aron98/load-lock@<version>`. Hooks never use the
network (npx `--offline`), are time-bounded, and exit 0 on any failure, so
a missing runtime never breaks a session. The MCP server's first start may
download the package through npx. To avoid that, install the CLI once:
`npm i -g @aron98/load-lock`.

Details: `docs/OPERATIONS.md` ("Plugin launcher", "Claude Code plugin").
