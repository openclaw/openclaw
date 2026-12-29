import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export type ReplyRecipient = { agentId: string; sessionKey: string };

export function readReplyRecipient(message: unknown): ReplyRecipient | undefined {
  const metadata = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
  const recipient = asOptionalRecord(metadata?.replyRecipient);
  const agentId = normalizeOptionalString(recipient?.agentId);
  const sessionKey = normalizeOptionalString(recipient?.sessionKey);
  return agentId && sessionKey ? { agentId, sessionKey } : undefined;
}

export function withReplyRecipient<T extends object>(message: T, recipient?: ReplyRecipient): T {
  const metadata = asOptionalRecord(Reflect.get(message, "__openclaw"));
  if (!recipient && !(metadata && Object.hasOwn(metadata, "replyRecipient"))) {
    return message;
  }
  const { replyRecipient: _replyRecipient, ...rest } = metadata ?? {};
  return {
    ...message,
    __openclaw: { ...rest, ...(recipient ? { replyRecipient: recipient } : {}) },
  };
}
