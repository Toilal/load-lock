/** The descriptor of every harness `install` supports. */
import { claudeCode } from "./claude-code.js";
import { cline } from "./cline.js";
import { codex } from "./codex.js";
import { copilotCli } from "./copilot-cli.js";
import { cursor } from "./cursor.js";
import { geminiCli } from "./gemini-cli.js";
import { goose } from "./goose.js";
import { omac } from "./omac.js";
import { openCode } from "./opencode.js";
import { rooCode } from "./roo-code.js";
import type { Harness, HarnessDescriptor } from "./types.js";

export const DESCRIPTORS: Record<Harness, HarnessDescriptor> = {
  "claude-code": claudeCode,
  opencode: openCode,
  codex,
  cursor,
  "gemini-cli": geminiCli,
  "copilot-cli": copilotCli,
  cline,
  "roo-code": rooCode,
  goose,
  omac,
};

/** The harness of that name or alias. */
export function findHarness(name: string): HarnessDescriptor | undefined {
  return Object.values(DESCRIPTORS).find((d) => d.id === name || d.aliases?.includes(name));
}
