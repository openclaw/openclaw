import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { isSessionProjectionToolContinuation } from "../../../../packages/gateway-client/src/session-projection-final-identity.js";
import {
  extractAssistantTextForPhase,
  resolveAssistantMessagePhase,
} from "../../../../src/shared/chat-message-content.js";
import type { MessageGroup } from "../../lib/chat/chat-types.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import { resolveMessageRole } from "../../lib/chat/message-normalizer.ts";
import { isVisibleChatHistoryMessage } from "../../lib/chat/message-visibility.ts";
import { isTalkTranscriptMessage } from "./chat-thread-item-identity.ts";
import {
  isKeyedAssistantStreamFallbackMessage,
  isTalkConsultRun,
  transcriptRunId,
} from "./chat-thread-run-identity.ts";
import { assistantGroupIsIndependentBoundary } from "./chat-turn-boundary.ts";
import { extractMessageMediaText } from "./components/chat-message-media-projection.ts";
import { isLiveTerminalForRun, readLiveTerminalDisposition } from "./terminal-message-identity.ts";

export function isProviderVoiceTranscript(message: unknown): boolean {
  const record = asRecord(message);
  return (
    record?.role === "assistant" &&
    asRecord(record["__openclaw"])?.voiceTranscript === "provider-owned"
  );
}

// A voice turn without a delivery stays in its own row when history replaces
// the live caption. Similar wording does not establish a link to an answer.
export function isStandaloneTalkSpeech(message: unknown): boolean {
  const record = asRecord(message);
  return (
    record?.role === "assistant" &&
    isTalkTranscriptMessage(message) &&
    !isProviderVoiceTranscript(message)
  );
}

export function explicitlyAbortedRunId(message: unknown): string | undefined {
  const disposition = readLiveTerminalDisposition(message);
  if (disposition !== null) {
    return disposition === "aborted" ? transcriptRunId(message) : undefined;
  }
  const abort = asRecord(asRecord(message)?.openclawAbort);
  return abort?.aborted === true && typeof abort.runId === "string" ? abort.runId : undefined;
}

export function assistantMessageIsInterrupted(message: unknown): boolean {
  const record = asRecord(message);
  const stopReason = typeof record?.stopReason === "string" ? record.stopReason.toLowerCase() : "";
  return (
    readLiveTerminalDisposition(message) !== null ||
    asRecord(record?.openclawAbort)?.aborted === true ||
    ["aborted", "cancelled", "canceled", "timeout", "timed_out"].includes(stopReason)
  );
}

export function resolveAssistantReplyPhase(message: unknown) {
  if (isKeyedAssistantStreamFallbackMessage(message)) {
    return "commentary";
  }
  if (extractAssistantTextForPhase(message, { phase: "final_answer" })) {
    return "final_answer";
  }
  const phase = resolveAssistantMessagePhase(message);
  if (phase) {
    return phase;
  }
  const record = asRecord(message);
  const metadata = asRecord(record?.["__openclaw"]);
  return metadata?.mirrorOrigin === "codex-app-server" &&
    metadata.runTerminal === true &&
    record?.stopReason === "stop" &&
    !assistantMessageIsInterrupted(message)
    ? "final_answer"
    : undefined;
}

export function assistantMessageCanOwnTurnActions(message: unknown, explicitOnly = false): boolean {
  const record = asRecord(message);
  const phase = resolveAssistantReplyPhase(message);
  const stopReason = record?.stopReason;
  const metadata = asRecord(record?.["__openclaw"]);
  if (
    !(extractTextCached(message)?.trim() || extractMessageMediaText(message)) ||
    assistantMessageIsInterrupted(message) ||
    isProviderVoiceTranscript(message) ||
    phase === "commentary" ||
    stopReason === "toolUse" ||
    stopReason === "error" ||
    (metadata?.mirrorOrigin === "codex-app-server" && metadata.runTerminal !== true)
  ) {
    return false;
  }
  return !explicitOnly || phase === "final_answer" || stopReason === "stop";
}

export function talkAnswerRunId(message: unknown): string | undefined {
  const runId = transcriptRunId(message);
  return isTalkConsultRun(runId) &&
    resolveMessageRole(message) === "assistant" &&
    assistantMessageCanOwnTurnActions(message, true)
    ? runId
    : undefined;
}

// A Talk progress row groups later tool updates. A caption anchored to that
// row would move past each new update, both live and when saved.
export function talkProgressRunId(message: unknown): string | undefined {
  const runId = transcriptRunId(message);
  if (!runId || !isTalkConsultRun(runId)) {
    return undefined;
  }
  const role = resolveMessageRole(message);
  return role === "user" ||
    (role === "assistant" &&
      (hasTerminalRunOutcome(message, runId) || assistantMessageCanOwnTurnActions(message)))
    ? undefined
    : runId;
}

export function hasTerminalRunOutcome(message: unknown, runId: string): boolean {
  const record = asRecord(message);
  const metadata = asRecord(record?.["__openclaw"]);
  if (
    isLiveTerminalForRun(message, runId) ||
    metadata?.runTerminal === true ||
    assistantMessageIsInterrupted(message) ||
    record?.stopReason === "error"
  ) {
    return true;
  }
  const phase = resolveAssistantReplyPhase(message);
  return (
    record?.stopReason !== "toolUse" &&
    !isProviderVoiceTranscript(message) &&
    phase !== "commentary" &&
    metadata?.mirrorOrigin !== "codex-app-server" &&
    (phase === "final_answer" || record?.stopReason === "stop")
  );
}

export function isCompletedAssistantReply(message: unknown, runId?: string): boolean {
  return (
    !isSessionProjectionToolContinuation(message) &&
    isVisibleChatHistoryMessage(message) &&
    assistantMessageCanOwnTurnActions(message, runId === undefined) &&
    (runId === undefined || hasTerminalRunOutcome(message, runId))
  );
}

export function assistantMessageKind(
  message: unknown,
  visibleContent: MessageGroup["visibleContent"],
) {
  if (isProviderVoiceTranscript(message)) {
    return "voice-transcript";
  }
  if (isStandaloneTalkSpeech(message)) {
    return "talk-speech";
  }
  return (
    resolveAssistantReplyPhase(message) ??
    (asRecord(message)?.stopReason === "toolUse"
      ? "commentary"
      : visibleContent === "none"
        ? "activity"
        : "reply")
  );
}

export function groupEndsRunInFailure(group: MessageGroup): boolean {
  return group.messages.some(
    ({ message }) =>
      assistantMessageIsInterrupted(message) || asRecord(message)?.stopReason === "error",
  );
}

export function assistantGroupCanOwnActiveRunStatus(group: MessageGroup): boolean {
  return (
    group.role.toLowerCase() === "assistant" &&
    !assistantGroupIsIndependentBoundary(group) &&
    !group.messages.some(({ message }) => isProviderVoiceTranscript(message)) &&
    (group.visibleContent === "text" || group.visibleContent === "non-text")
  );
}
