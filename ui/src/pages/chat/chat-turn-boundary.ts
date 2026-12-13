import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatItem, MessageGroup, NormalizedMessage } from "../../lib/chat/chat-types.ts";
import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import {
  normalizeMessage,
  normalizeRoleForGrouping,
  resolveMessageRole,
} from "../../lib/chat/message-normalizer.ts";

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

// Background result publication owns this identity independently of the foreground run.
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

export function assistantGroupIsIndependentBoundary(group: MessageGroup): boolean {
  return (
    assistantGroupIsForwardedBoundary(group) ||
    group.messages.some(({ message }) => assistantMessageIsAutomationResult(message))
  );
}

/**
 * A peer `sessions_send` request whose own run answers the requesting session.
 * Only the Gateway's recorded fact counts: the same provenance also marks
 * steers and self-sends, whose replies belong to this chat.
 */
export function readSourceReplyRun(
  message: unknown,
): { runId: string; sessionKey: string } | undefined {
  const record = asRecord(message);
  const provenance = asRecord(record?.provenance);
  const sessionKey = provenance?.sourceSessionKey;
  if (
    asRecord(record?.["__openclaw"])?.repliesToSource !== true ||
    provenance?.kind !== "inter_session" ||
    provenance.sourceTool !== "sessions_send" ||
    typeof sessionKey !== "string" ||
    !sessionKey
  ) {
    return undefined;
  }
  const inputKey = readChatThreadMessageIdentity(message)?.idempotencyKey;
  const runId = inputKey?.endsWith(":user") ? inputKey.slice(0, -":user".length) : undefined;
  return runId ? { runId, sessionKey } : undefined;
}

/** A settled reply addressed to another session renders collapsed. */
export function isSessionReplyGroup(group: MessageGroup): boolean {
  return Boolean(group.recipientSession) && !group.isStreaming;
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

// Display attribution also accepts projected source metadata; turn ownership
// above requires the original forwarded-input provenance.
export function hasForwardedSource(group: MessageGroup): boolean {
  return Boolean(group.senderSession) || assistantGroupIsForwardedBoundary(group);
}

export type ProjectedContinuationSource = "exec" | "restart" | "subagent";

export function projectedContinuationBoundary(key: string, timestamp: number): ChatItem {
  return { kind: "notice", key: `resume:${key}`, handoffBoundary: true, text: "", timestamp };
}

/** What woke a row that resumes this session's own work after a hidden wake. */
export function readProjectedContinuation(
  message: unknown,
): ProjectedContinuationSource | undefined {
  const source = asRecord(asRecord(asRecord(message)?.["__openclaw"])?.continuation)?.source;
  return source === "exec" || source === "restart" || source === "subagent" ? source : undefined;
}

/** A continuation keeps the turn it resumes, even where the row also carries `turnBoundary`. */
export function messageStartsProjectedTurnBoundary(message: unknown): boolean {
  return (
    asRecord(asRecord(message)?.["__openclaw"])?.turnBoundary === true &&
    !readProjectedContinuation(message)
  );
}

/** Canonical user-turn boundary shared by insertion, outcome, and collapse projections. */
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

/** Display segments also separate projected sources, without claiming execution ownership. */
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
