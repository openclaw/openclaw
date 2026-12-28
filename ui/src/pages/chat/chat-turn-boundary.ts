import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isOpenClawAutomationResultMessage } from "../../../../src/shared/transcript-only-openclaw-assistant.js";
import type { ChatItem, MessageGroup, NormalizedMessage } from "../../lib/chat/chat-types.ts";
import { userTurnRunId } from "../../lib/chat/history-message-identity.ts";
import {
  normalizeMessage,
  normalizeRoleForGrouping,
  resolveMessageRole,
} from "../../lib/chat/message-normalizer.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";

export function safeNormalizeMessage(message: unknown): NormalizedMessage | null {
  if (!asRecord(message)) {
    return null;
  }
  try {
    return normalizeMessage(message);
  } catch {
    return null;
  }
}

export function readAutomationRun(message: unknown) {
  const provenance = asRecord(asRecord(message)?.provenance);
  if (provenance?.kind !== "internal_system" || provenance.sourceTool !== "cron") {
    return undefined;
  }
  const { jobId, runId, sourceSessionKey } = provenance;
  return typeof jobId === "string" &&
    jobId &&
    typeof runId === "string" &&
    runId &&
    typeof sourceSessionKey === "string" &&
    sourceSessionKey
    ? { jobId, runId, sourceSessionKey }
    : undefined;
}

function messageIsForwardedBoundary(message: unknown): boolean {
  const provenance = asRecord(asRecord(message)?.provenance);
  return (
    (provenance?.kind === "inter_session" && provenance.sourceTool === "sessions_send") ||
    Boolean(readAutomationRun(message))
  );
}

function assistantGroupIsForwardedBoundary(group: MessageGroup): boolean {
  return group.messages.some(({ message }) => messageIsForwardedBoundary(message));
}

export function assistantMessageIsAutomationResult(message: unknown): boolean {
  const record = asRecord(message);
  const automation = asRecord(record?.openclawAutomation);
  return (
    record?.role === "assistant" &&
    automation?.kind === "cron" &&
    typeof automation.jobId === "string" &&
    Boolean(automation.jobId.trim()) &&
    typeof automation.runId === "string" &&
    Boolean(automation.runId.trim())
  );
}

export function assistantMessageIsDeliveredSend(message: unknown): boolean {
  if (!isOpenClawAutomationResultMessage(message)) {
    return false;
  }
  const automation = asRecord(asRecord(message)?.openclawAutomation);
  return !automation || automation.kind === "session";
}

export function assistantGroupIsIndependentBoundary(group: MessageGroup): boolean {
  return (
    assistantGroupIsForwardedBoundary(group) ||
    group.messages.some(({ message }) => assistantMessageIsAutomationResult(message))
  );
}

export function isInterSessionMessage(message: unknown): boolean {
  const provenance = asRecord(asRecord(message)?.provenance);
  return provenance?.kind === "inter_session";
}

export function readInterSessionSummary(message: unknown): string | undefined {
  const provenance = asRecord(asRecord(message)?.provenance);
  return provenance?.kind === "inter_session" && typeof provenance.sourceSummary === "string"
    ? provenance.sourceSummary
    : undefined;
}

export function isSessionActivityGroup(group: MessageGroup): boolean {
  return (
    group.role === "assistant" &&
    !group.isStreaming &&
    group.messages.length > 0 &&
    group.messages.every(
      ({ message }) => isInterSessionMessage(message) || readAutomationRun(message),
    )
  );
}

export function hasForwardedSource(group: MessageGroup): boolean {
  return Boolean(group.senderSession) || assistantGroupIsForwardedBoundary(group);
}

export type ProjectedContinuationSource = "exec" | "restart" | "subagent";

export function projectedContinuationBoundary(
  key: string,
  timestamp: number,
  continuationRunId?: string,
): ChatItem {
  return {
    kind: "notice",
    key: `resume:${key}`,
    handoffBoundary: true,
    continuationRunId,
    text: "",
    timestamp,
  };
}

export function readHandoffSourceRunId(message: unknown) {
  return normalizeOptionalString(asRecord(asRecord(message)?.["__openclaw"])?.handoffSourceRunId);
}

export function readProjectedContinuation(
  message: unknown,
): ProjectedContinuationSource | undefined {
  const source = asRecord(asRecord(asRecord(message)?.["__openclaw"])?.continuation)?.source;
  return source === "exec" || source === "restart" || source === "subagent" ? source : undefined;
}

export function isDirectAnswer(
  group: Pick<
    MessageGroup,
    "replyToMessage" | "replyTurnSource" | "replyPreviousMessageId" | "runId" | "messages"
  >,
) {
  const source = group.replyToMessage;
  if (
    !source ||
    (group.replyTurnSource && source.key !== group.replyTurnSource.key) ||
    (persistedMessageEntryId(source.message) ?? source.key) !== group.replyPreviousMessageId ||
    readProjectedContinuation(group.messages[0]?.message)
  ) {
    return false;
  }
  const promptRun = persistedSteerTargetRunId(source.message) ?? userTurnRunId(source.message);
  return !promptRun || !group.runId || promptRun === group.runId;
}

export function messageStartsProjectedTurnBoundary(message: unknown): boolean {
  return (
    asRecord(asRecord(message)?.["__openclaw"])?.turnBoundary === true &&
    !readProjectedContinuation(message)
  );
}

export function chatItemStartsUserTurn(item: ChatItem | MessageGroup): boolean {
  if (item.kind === "notice") {
    return item.startsTurn === true;
  }
  if (item.kind === "message") {
    const role = normalizeRoleForGrouping(resolveMessageRole(item.message));
    return (
      item.startsTurn === true ||
      role === "user" ||
      messageStartsProjectedTurnBoundary(item.message) ||
      (role === "assistant" &&
        (messageIsForwardedBoundary(item.message) ||
          assistantMessageIsAutomationResult(item.message)))
    );
  }
  if (item.kind !== "group") {
    return false;
  }
  const role = item.role.toLowerCase();
  return (
    role === "user" ||
    messageStartsProjectedTurnBoundary(item.messages[0]?.message) ||
    (role === "assistant" && assistantGroupIsIndependentBoundary(item))
  );
}

export function chatItemStartsDisplayTurn(item: ChatItem | MessageGroup): boolean {
  if (chatItemStartsUserTurn(item)) {
    return true;
  }
  if (item.kind === "group") {
    return normalizeRoleForGrouping(item.role) === "assistant" && hasForwardedSource(item);
  }
  const message = item.kind === "message" ? safeNormalizeMessage(item.message) : null;
  return Boolean(
    message && normalizeRoleForGrouping(message.role) === "assistant" && message.senderSession,
  );
}
