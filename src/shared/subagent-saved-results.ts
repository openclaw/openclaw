import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { extractAssistantPhaseText, resolveAssistantMessagePhase } from "./chat-message-content.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "./transcript-only-openclaw-assistant.js";

export function hasCompletedTaskReply(reportId: string, messages: Iterable<unknown>): boolean {
  const replies = new Set<string>();
  for (const value of messages) {
    const message = asOptionalRecord(value);
    const meta = asOptionalRecord(message?.["__openclaw"]);
    const runId = meta?.runId;
    if (typeof runId !== "string" || !runId) {
      continue;
    }
    if (message?.role === "user" && meta?.replyToId === reportId) {
      replies.add(runId);
    }
    if (
      message?.role === "assistant" &&
      replies.has(runId) &&
      (message.stopReason === "stop" ||
        (message.stopReason === undefined &&
          resolveAssistantMessagePhase(message) === "final_answer")) &&
      !asOptionalRecord(message.openclawAbort)?.aborted &&
      !isTranscriptOnlyOpenClawAssistantMessage(message) &&
      extractAssistantPhaseText(message)?.trim()
    ) {
      return true;
    }
  }
  return false;
}

const REASONS = ["usage_limit", "billing", "busy", "sign_in", "unknown"] as const;
export type SavedTaskResults = {
  id: string;
  sessionId: string;
  reason: (typeof REASONS)[number];
  tasks: {
    runId: string;
    label: string;
    sessionKey: string;
    canOpen?: true;
    stopped?: true;
    question?: string;
  }[];
};

export function readSavedTaskResults(value: unknown): SavedTaskResults | undefined {
  const record = asOptionalRecord(value);
  const reason = REASONS.find((candidate) => candidate === record?.reason);
  if (
    !record ||
    typeof record.id !== "string" ||
    !record.id ||
    typeof record.sessionId !== "string" ||
    !record.sessionId ||
    !reason ||
    !Array.isArray(record.tasks) ||
    !record.tasks.length
  ) {
    return undefined;
  }
  const tasks: SavedTaskResults["tasks"] = [];
  for (const taskValue of record.tasks) {
    const task = asOptionalRecord(taskValue);
    if (
      !task ||
      typeof task.runId !== "string" ||
      !task.runId ||
      typeof task.label !== "string" ||
      !task.label.trim() ||
      typeof task.sessionKey !== "string" ||
      !task.sessionKey ||
      (task.canOpen !== undefined && task.canOpen !== true) ||
      (task.stopped !== undefined && task.stopped !== true) ||
      (task.question !== undefined && typeof task.question !== "string")
    ) {
      return undefined;
    }
    tasks.push({
      runId: task.runId,
      label: task.label,
      sessionKey: task.sessionKey,
      ...(task.canOpen === true ? { canOpen: true } : {}),
      ...(task.stopped === true ? { stopped: true } : {}),
      question: task.question,
    });
  }
  return { id: record.id, sessionId: record.sessionId, reason, tasks };
}
