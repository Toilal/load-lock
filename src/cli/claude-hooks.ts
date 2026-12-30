/**
 * The hooks load-lock gives Claude Code: written by the loose install, and
 * committed as `plugins/claude-code/hooks/hooks.json` for the plugin
 * (`src/test/plugin.test.ts` compares the two).
 */

/** How long an `await-offer` watcher waits for an offer, unless LOAD_LOCK_AWAIT_MS says otherwise. */
export const AWAIT_OFFER_MS = 4 * 60 * 60_000;

/** Claude Code stops an `asyncRewake` hook at its timeout, 600 s when it has none. */
const WATCHER = { async: true, asyncRewake: true, timeout: AWAIT_OFFER_MS / 1000 + 60 };

/** The tools that queue, of the loose MCP server and of the plugin's. */
const QUEUEING_TOOLS = "^mcp__(plugin_load-lock-plugin_)?load-lock__(acquire|rejoin)$";

const HOOKS: Record<string, [sub: string, options: Record<string, unknown>, matcher?: string][]> = {
  SessionStart: [
    ["session-start", { timeout: 30 }],
    ["await-offer", WATCHER],
  ],
  PreToolUse: [["check-command", { timeout: 5 }, "^Bash$"]],
  PostToolUse: [
    ["await-offer", WATCHER, QUEUEING_TOOLS],
    ["tell-queued", { timeout: 10 }, QUEUEING_TOOLS],
  ],
  Stop: [
    ["stop", { timeout: 30 }],
    ["await-offer", WATCHER],
  ],
  SessionEnd: [["session-end", { timeout: 5 }]],
};

/** `<event>:<sub>` of each hook, as the inventory of `setup` lists them. */
export const CLAUDE_HOOKS = Object.entries(HOOKS).flatMap(([event, hooks]) => hooks.map(([sub]) => `${event}:${sub}`));

/** The `hooks` section, `command` giving the command that runs `load-lock hook claude-code <sub>`. */
export function claudeHooks(command: (sub: string) => string): Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> {
  return Object.fromEntries(
    Object.entries(HOOKS).map(([event, hooks]) => [
      event,
      hooks.map(([sub, options, matcher]) => ({ ...(matcher && { matcher }), hooks: [{ type: "command", command: command(sub), ...options }] })),
    ]),
  );
}
