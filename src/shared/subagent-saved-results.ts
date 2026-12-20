import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { hasPersistedMedia } from "../sessions/user-turn-media.js";
import { projectAssistantDisplayContent } from "./assistant-display-content.js";
import {
  extractAssistantPhaseText,
  isSilentAssistantTranscriptMessage,
  resolveAssistantMessagePhase,
} from "./chat-message-content.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "./transcript-only-openclaw-assistant.js";

function completedReply(raw: Record<string, unknown>) {
  const message = projectAssistantDisplayContent(raw);
  const phase = resolveAssistantMessagePhase(message);
  const meta = asOptionalRecord(message["__openclaw"]);
  return (
    phase !== "commentary" &&
    (message.stopReason === "stop" ||
      (message.stopReason === undefined && phase === "final_answer")) &&
    !asOptionalRecord(message.openclawAbort)?.aborted &&
    meta?.voiceTranscript !== "provider-owned" &&
    (meta?.mirrorOrigin !== "codex-app-server" || meta.runTerminal === true) &&
    !isTranscriptOnlyOpenClawAssistantMessage(message) &&
    !isSilentAssistantTranscriptMessage(message) &&
    (extractAssistantPhaseText(message)?.trim() || hasPersistedMedia(message))
  );
}

export type SavedTaskRecovery = { answered?: true; stoppedRunIds?: string[] };

export function resolveSavedTaskRecovery(
  report: SavedTaskResults,
  reportId: string | undefined,
  laterMessages: Iterable<unknown>,
): SavedTaskRecovery {
  const replies = new Set<string>();
  const stopped = new Set<string>();
  for (const value of laterMessages) {
    const message = asOptionalRecord(value);
    if (
      message?.customType === "subagent-completion-notice" &&
      (message.role === "custom" || message.type === "custom_message")
    ) {
      const newer = readSavedTaskResults(asOptionalRecord(message.details)?.savedResults);
      if (newer?.sessionId === report.sessionId && newer.id !== report.id) {
        for (const task of newer.tasks) {
          if (task.stopped) {
            stopped.add(task.runId);
          }
        }
      }
      continue;
    }
    const meta = asOptionalRecord(message?.["__openclaw"]);
    const runId = meta?.runId;
    if (!reportId || typeof runId !== "string" || !runId) {
      continue;
    }
    if (message?.role === "user" && meta?.replyToId === reportId) {
      replies.add(runId);
    }
    if (message?.role === "assistant" && replies.has(runId) && completedReply(message)) {
      return { answered: true };
    }
  }
  const stoppedRunIds = report.tasks
    .filter((task) => stopped.has(task.runId))
    .map((task) => task.runId);
  return stoppedRunIds.length ? { stoppedRunIds } : {};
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
    resultRange?: { start: number; end: number };
  }[];
};

export function selectSavedTasks(report: SavedTaskResults, recovery?: SavedTaskRecovery) {
  const tasks = report.tasks.filter((task) => !recovery?.stoppedRunIds?.includes(task.runId));
  const remaining = tasks.filter((task) => !task.stopped);
  const partial = remaining.length !== report.tasks.length;
  const ranges = partial ? remaining.flatMap((task) => task.resultRange ?? []) : [];
  const ready =
    remaining.length > 0 &&
    !remaining.some((task) => task.question) &&
    (!partial || ranges.length === remaining.length);
  return { tasks, remaining, ranges, ready };
}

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
    const range = asOptionalRecord(task.resultRange);
    const start = range?.start;
    const end = range?.end;
    const resultRange =
      typeof start === "number" &&
      typeof end === "number" &&
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      start >= 0 &&
      end > start
        ? { start, end }
        : undefined;
    tasks.push({
      ...(resultRange ? { resultRange } : {}),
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
