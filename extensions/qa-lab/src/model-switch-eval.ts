import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { readQaBootstrapScenarioCatalog } from "./scenario-catalog.js";
import type { runAgentPrompt } from "./suite-runtime-agent-process.js";

export async function seedModelSwitchMission(workspaceDir: string) {
  const code = randomUUID();
  await writeFile(
    path.join(workspaceDir, "QA_MODEL_SWITCH.md"),
    `Read code: ${code}\n${readQaBootstrapScenarioCatalog().kickoffTask}\n`,
  );
  return code;
}

export function hasModelSwitchRead(
  waited: Awaited<ReturnType<typeof runAgentPrompt>>["waited"],
  code: string,
) {
  const names = waited.terminalReceipt?.successfulToolNames;
  return (
    Array.isArray(names) &&
    (names.includes("read") || names.includes("exec") || names.includes("bash")) &&
    waited.terminalReply?.disposition === "visible" &&
    waited.terminalReply.text.includes(code)
  );
}

export function hasModelSwitchReplyShape(text: string) {
  return (
    text.length <= 280 && !text.includes("\n\n") && !text.includes("|---") && !text.includes("### ")
  );
}
