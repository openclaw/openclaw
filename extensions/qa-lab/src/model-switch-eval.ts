import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { extractGatewayMessageText } from "./gateway-log-sentinel.js";
import { readQaBootstrapScenarioCatalog } from "./scenario-catalog.js";
import { readQaSessionTranscriptEvents } from "./suite-runtime-agent-session.js";
import { projectQaToolActivity } from "./tool-activity.js";

export async function hasModelSwitchRead(
  env: Parameters<typeof readQaSessionTranscriptEvents>[0],
  sessionKey: string,
  receipt: Record<string, unknown>,
) {
  const names = receipt.successfulToolNames;
  if (!Array.isArray(names)) {
    return false;
  }
  if (names.includes("read")) {
    return true;
  }
  if (!names.includes("bash") || typeof receipt.runId !== "string") {
    return false;
  }
  const { sessionId, events } = await readQaSessionTranscriptEvents(env, sessionKey);
  if (sessionId !== receipt.sessionId) {
    return false;
  }
  const turn = events.filter((event) => {
    const message = isRecord(event) && isRecord(event.message) ? event.message : undefined;
    const meta = message?.__openclaw;
    return (
      isRecord(meta) && meta.mirrorOrigin === "codex-app-server" && meta.runId === receipt.runId
    );
  });
  const missionLines = readQaBootstrapScenarioCatalog().kickoffTask.split("\n").filter(Boolean);
  return projectQaToolActivity(turn).some(({ toolName, successful, input, result }) => {
    if (toolName !== "bash" || !successful || !isRecord(input) || !result) {
      return false;
    }
    const output = extractGatewayMessageText(result);
    return (
      typeof input.command === "string" &&
      input.command.includes("qa/scenarios/index.yaml") &&
      missionLines.some((line) => output.includes(line))
    );
  });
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
