import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";

registerChatComposerEnglish();

type ChatSendAckStatus = "started" | "in_flight" | "ok" | "timeout" | "error";

export type ChatSendAck = {
  runId: string;
  status: ChatSendAckStatus;
  stopReason?: "restart";
  messageSeq?: number;
  interruptedActiveRun?: true;
};

const ACTIVE_LEAF_CHANGED_ERROR_REASON = "active-leaf-changed";

export function isActiveLeafChangedError(err: unknown): err is GatewayRequestError {
  return (
    err instanceof GatewayRequestError &&
    asOptionalRecord(err.details)?.reason === ACTIVE_LEAF_CHANGED_ERROR_REASON
  );
}

function normalizeChatSendAckStatus(status: unknown): ChatSendAckStatus {
  return status === "in_flight" || status === "ok" || status === "timeout" || status === "error"
    ? status
    : "started";
}

export function normalizeChatSendAck(payload: unknown, fallbackRunId: string): ChatSendAck {
  if (!payload || typeof payload !== "object") {
    return { runId: fallbackRunId, status: "started" };
  }
  const record = payload as Record<string, unknown>;
  const runId = normalizeOptionalString(record.runId) ?? fallbackRunId;
  const messageSeq = asPositiveSafeInteger(record.messageSeq);
  return {
    runId,
    status: normalizeChatSendAckStatus(record.status),
    ...(record.interruptedActiveRun === true ? { interruptedActiveRun: true as const } : {}),
    ...(messageSeq !== undefined ? { messageSeq } : {}),
    ...(record.stopReason === "restart" ? { stopReason: "restart" as const } : {}),
  };
}

export type TerminalFailureChatSendAck = ChatSendAck & { status: "timeout" | "error" };

export function isTerminalFailureChatSendAck(
  ack: ChatSendAck | null,
): ack is TerminalFailureChatSendAck {
  return ack?.status === "timeout" || ack?.status === "error";
}

export function formatTerminalChatSendAckError(
  ack: TerminalFailureChatSendAck,
  context: "chat" | "detached",
): string {
  return ack.status === "error"
    ? t("chat.sendErrors.sendFailed")
    : context === "detached"
      ? t("chat.sendErrors.detachedMessageNotAccepted")
      : t("chat.sendErrors.messageNotAccepted");
}
