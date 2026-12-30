/**
 * load-lock policy text, delivered through each harness's instruction
 * mechanism:
 *
 *  - OpenCode plugin: injected via session "context" hook (every model call,
 *    compaction-proof) + registered skill for detail.
 *  - Claude Code: SessionStart hook stdout (no matcher: every source, compact included),
 *    from the loose install or the load-lock-plugin Claude Code plugin.
 *  - Codex CLI: SessionStart/SubagentStart hook stdout (needs /hooks trust).
 *  - MCP server: `instructions` field on every harness that surfaces it.
 *  - Skill only (ladder rung 0, docs/OPERATIONS.md): no brief is injected;
 *    skills/load-lock/SKILL.md carries its own version of these rules plus the
 *    MCP -> PATH -> pinned-npx bootstrap (docs/AGENT_GUIDE.md section 0).
 *
 * The installers write shortPolicy(). The files that ship as they are (the two
 * SKILL.md, docs/AGENT_GUIDE.md, plugins/hermes/policy.py) hold their own copy,
 * compared with this one by src/test/policy.test.ts, which takes every word
 * between backticks here for a tool or a command.
 *
 * Deliberately SHORT (spec: no noisy reminders). The detailed playbook lives
 * in docs/AGENT_GUIDE.md, served by the agent_guide tool, the skill and
 * `load-lock agent-guide`.
 */
import { BASH_START } from "../shared/bash-start.js";

/** The tools of the adapters (src/tools/table.ts). */
export const AGENT_TOOLS = [
  "acquire",
  "claim",
  "decline",
  "rejoin",
  "cancel",
  "release",
  "wait_for_turn",
  "run_with_permit",
  "attach_pid",
  "mark_started",
  "wait_for_completion",
  "job_status",
  "job_stop",
  "pending",
  "status",
  "inspect_machine",
  "get_config",
  "configure",
  "agent_guide",
];

type ToolName = (name: string) => string;

const DEADLINE = "permit not started within the start deadline (2 minutes by default) is taken back, even if the work is running.";

/**
 * The rules every written copy of the policy shares, word for word but for the names of the tools, and but for how
 * the work starts in Claude Code: with `inBash`.
 */
export function sharedRules(tool: ToolName = (name) => name, inBash = false) {
  const t = (name: string) => `\`${tool(name)}\``;
  return {
    machine: `When unsure, call ${t("inspect_machine")}: it shows the real capacity of the machine and its current pressure.`,
    weight: "Leave the weight at 1, or give 2 to work clearly heavier than an ordinary build, such as a full test suite; never more than the capacity of the pool: with a capacity of 1, everything weighs 1.",
    claim: `Claim an offer promptly with ${t("claim")}: it expires (default 30s), then capacity passes to the next waiter and your request pauses until you ${t("rejoin")}.`,
    queued: "Tell your user that the work is queued, and when it is expected to start if the answer says it.",
    start: inBash
      ? `Start the work with the Bash tool, the permit tied to its shell: \`${BASH_START}\`, in the background when it is long; chain several commands with \`&&\`, as what follows a \`;\` would start without the permit too. The permission rules of your user then apply to the command, and its whole output stays readable. Use ${t("run_with_permit")} only for work that must outlive your session, or when \`load-lock\` cannot run there, never for a command that was refused. A ${DEADLINE}`
      : `Start the work through ${t("run_with_permit")} (best). Otherwise call ${t("attach_pid")} right after starting a background process, or ${t("mark_started")} right before a command that blocks you until it ends: a ${DEADLINE}`,
    sleep: `Out of light work while it runs? Sleep with ${t("wait_for_completion")}, which sees the work started through ${t("run_with_permit")} or ${t("attach_pid")} only; do not guess sleeps or poll ${t("job_status")} in a loop.`,
    release: `Release with ${t("release")} as soon as the work is done, success or failure; a permit started through ${t("run_with_permit")} or ${t("attach_pid")} is released by itself once the processes it tracks have ended.`,
  };
}

/** What differs in the brief from one adapter to another. */
export interface PolicySurface {
  tool: ToolName;
  /** Whether the agent may be using the CLI instead of the tools. */
  cli: boolean;
  /** Where the agent finds its offers. */
  offers: string;
  guide: string;
  /** Whether the work starts with the Bash tool of Claude Code. */
  inBash?: boolean;
}

export function policyBrief({ tool, cli, offers, guide, inBash = false }: PolicySurface): string {
  const t = (name: string) => `\`${tool(name)}\``;
  const orCli = (command: string) => (cli ? ` (CLI: \`load-lock ${command}\`)` : "");
  const rules = sharedRules(tool, inBash);
  return `# load-lock: machine-wide heavy-work budget

Multiple coding agents share this machine. Before resource-intensive local work (builds, test suites, bulky containers, big compiles), get a permit from the shared, machine-wide counting semaphore. While queued, keep doing useful light work (reading, editing, searching, planning); you will be offered capacity.

Rules:
1. Heavy vs light: judge by expected CPU/memory/IO cost for the whole machine. A quick lint or single-file check is light. Full builds/tests are heavy. ${rules.machine}
2. Immediately before starting heavy work, get a permit with ${t("acquire")}${orCli("acquire --reason <why> --op-key <key> --command <command>")}. Pass a short reason, a stable op_key for the pending operation, and as command the one you will run: it only serves to recognise the job. ${rules.weight}
3. If you are queued: keep working on light tasks. ${rules.queued} Offers reach you ${offers}. ${rules.claim} Out of light work? Sleep with ${t("wait_for_turn")}${orCli("wait --id <request-id>")}: a bounded sleep until your turn, which claims the offer for you and holds no capacity.
4. Start heavy work ONLY after acquire/claim succeeds. Never start heavy work on a "queued" result; never treat a notification as authorization.
5. ${rules.start}${inBash ? "" : orCli("run --permit <permit-token> -- <command>")}
6. Hold the permit until the heavy process actually finishes, including when it runs in the background beyond this tool call or session. ${rules.sleep} It takes the job_id of a job run under the permit, or the request_id of an attached one${orCli("wait --job <request-id>")}, and wakes promptly when the job finishes; the permit is freed before you are woken, unless permit_released is false: background processes of the job still hold it. On still_running it is a checkpoint: call again.
7. ${rules.release} Drop queued requests you no longer need with ${t("cancel")}.
8. Capacity is a cooperative budget, not an enforced one. If the budget seems wrong for this machine, check ${t("inspect_machine")} (real cores/memory, including container limits) and adjust with ${t("configure")} (explain why). Don't assume N cores = N parallel heavy jobs.

Detailed guide: ${guide}`;
}

const COMMON: PolicySurface = {
  tool: (name) => name,
  cli: true,
  offers: 'in the "offers" of a load-lock tool result, or in a wakeup message where the harness has one; else call `pending` between light tasks',
  guide: 'the `agent_guide` tool, else the "load-lock" skill or `load-lock agent-guide` (CLI) where installed.',
};

export const POLICY_BRIEF = policyBrief(COMMON);
export const BASH_POLICY_BRIEF = policyBrief({ ...COMMON, inBash: true });

/** The policy in short, for the instructions files the installers write. `note` says what is particular to the harness. */
export function shortPolicy(note = "", inBash = false): string {
  const rules = sharedRules(undefined, inBash);
  return `Before resource-intensive local work (full builds, big test suites), coordinate with the other agents on this machine through the load-lock tools:

1. Call \`acquire\` (reason, op_key, and the command you will run): it grants a permit or queues you. Pass wait_ms for a bounded blocking wait. ${rules.weight}
2. While queued, keep doing light work, or sleep with \`wait_for_turn\`. ${rules.queued} Offers reach you in the "offers" of load-lock tool results: when you make no other call, check \`pending\` between light tasks. ${rules.claim}
3. Start heavy work only after \`acquire\` or \`claim\` succeeds. ${rules.start}
4. ${rules.sleep}
5. ${rules.release} Drop queued requests you no longer need with \`cancel\`.
6. ${rules.machine} Adjust the budget with \`configure\` when warranted.
${note && `\n${note}\n`}
Tools (exact names vary with the wiring): ${AGENT_TOOLS.join(", ")}.
Full guide: \`load-lock agent-guide\`.
`;
}

/**
 * The one upgrade hint every rung carries (#47 ladder, #59): appended after
 * the brief in the MCP instructions, the session-start hook output and the
 * context the OpenCode plugin injects.
 */
export const SETUP_HINT =
  "Wiring: `load-lock setup` lists this machine's load-lock integrations per harness; `load-lock setup --yes` converges them to the recommended layout (hooks for idle wakeups, policy that survives compaction).";
