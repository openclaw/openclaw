import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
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
    (names.includes("read") || names.includes("bash")) &&
    waited.terminalReply?.disposition === "visible" &&
    waited.terminalReply.text.includes(code)
  );
}

export function hasModelSwitchContinuitySignal(text: string) {
  const lower = normalizeLowercaseStringOrEmpty(text);
  const mentionsHandoff =
    lower.includes("handoff") ||
    lower.includes("handed off the model") ||
    lower.includes("model switch") ||
    lower.includes("switched");
  const mentionsKickoffTask =
    lower.includes("qa_kickoff_task") ||
    lower.includes("qa/scenarios/index.yaml") ||
    lower.includes("scenario pack") ||
    lower.includes("kickoff task") ||
    lower.includes("kickoff note") ||
    lower.includes("qa mission") ||
    (lower.includes("source and docs") &&
      lower.includes("qa-channel scenarios") &&
      lower.includes("worked") &&
      lower.includes("blocked") &&
      lower.includes("follow-up"));
  const hasScopeLeak =
    lower.includes("subagent-handoff") ||
    lower.includes("delegated task") ||
    lower.includes("final qa tally") ||
    lower.includes("qa run complete") ||
    lower.includes("all mandatory scenarios");
  const looksOverlong =
    text.length > 280 || text.includes("\n\n") || text.includes("|---") || text.includes("### ");
  return mentionsHandoff && mentionsKickoffTask && !hasScopeLeak && !looksOverlong;
}
