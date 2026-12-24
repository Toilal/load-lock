/** The hooks the loose install gives Claude Code. */

/** Woken by `asyncRewake`: exit 2 + stderr. */
const WATCHER = { async: true, asyncRewake: true };

const HOOKS: Record<string, [sub: string, options: Record<string, unknown>][]> = {
  SessionStart: [
    ["session-start", {}],
    ["await-offer", WATCHER],
  ],
  Stop: [["stop", {}]],
  SessionEnd: [["session-end", {}]],
};

/** `<event>:<sub>` of each hook, as the inventory of `setup` lists them. */
export const CLAUDE_HOOKS = Object.entries(HOOKS).flatMap(([event, hooks]) => hooks.map(([sub]) => `${event}:${sub}`));

/** The `hooks` section, `command` giving the command that runs `load-lock hook claude-code <sub>`. */
export function claudeHooks(command: (sub: string) => string): Record<string, { hooks: Record<string, unknown>[] }[]> {
  return Object.fromEntries(
    Object.entries(HOOKS).map(([event, hooks]) => [event, hooks.map(([sub, options]) => ({ hooks: [{ type: "command", command: command(sub), ...options }] }))]),
  );
}
