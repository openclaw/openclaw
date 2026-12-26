import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function normalizeTerminalChatSendAckStatus(
  status: unknown,
): "ok" | "timeout" | "error" | undefined {
  const normalized = normalizeLowercaseStringOrEmpty(status);
  return normalized === "ok" || normalized === "timeout" || normalized === "error"
    ? normalized
    : undefined;
}

export function isPreAdmissionRetryStopReason(reason: unknown): boolean {
  return reason === "rpc" || reason === "timeout" || reason === "stop" || reason === "aborted";
}
