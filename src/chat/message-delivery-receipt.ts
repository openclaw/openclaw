import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export function hasConfirmedMessageDelivery(receipt: Record<string, unknown>, toolName: unknown) {
  if (
    (toolName !== "message" &&
      toolName !== "sessions_send" &&
      toolName !== "conversations_send" &&
      toolName !== "conversations_turn") ||
    receipt.ok !== true ||
    receipt.status !== undefined ||
    receipt.messageDelivery ||
    receipt.sentBeforeError === true ||
    receipt.dryRun === true ||
    receipt.isError === true ||
    receipt.error ||
    receipt.success === false ||
    receipt.complete === false ||
    receipt.delivered === false ||
    receipt.sent === false ||
    receipt.changed === false
  ) {
    return false;
  }
  if (receipt.deliveryStatus === "sent") {
    return true;
  }
  if (toolName !== "message" || receipt.deliveryStatus !== undefined) {
    return false;
  }
  const id = normalizeOptionalString(receipt.messageId);
  return Boolean(id && !/^(?:ok|unknown|skipped|suppressed)$/iu.test(id));
}
