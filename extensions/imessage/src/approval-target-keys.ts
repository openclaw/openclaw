import { chatContextFromIMessageTarget } from "./chat-context.js";
import type { IMessagePayload } from "./monitor/types.js";
import { normalizeIMessageHandle, parseIMessageTarget } from "./targets.js";

export type IMessageApprovalConversationKey = {
  chatGuid?: string;
  chatIdentifier?: string;
  chatId?: number | string;
  handle?: string;
};

function chatIdToKeyValue(chatId: number | string | undefined): string | null {
  if (chatId == null || chatId === "") {
    return null;
  }
  if (typeof chatId === "number") {
    return Number.isFinite(chatId) && chatId > 0 ? String(chatId) : null;
  }
  const value = chatId.trim();
  return value || null;
}

function enumerateConversationKeyForms(conversation: IMessageApprovalConversationKey): string[] {
  const forms: string[] = [];
  const chatGuid = conversation.chatGuid?.trim();
  if (chatGuid) {
    forms.push(`chat_guid:${chatGuid}`);
  }
  const chatIdentifier = conversation.chatIdentifier?.trim();
  if (chatIdentifier) {
    forms.push(`chat_identifier:${chatIdentifier}`);
  }
  const chatIdValue = chatIdToKeyValue(conversation.chatId);
  if (chatIdValue) {
    forms.push(`chat_id:${chatIdValue}`);
  }
  const handle = conversation.handle?.trim();
  if (handle) {
    forms.push(`handle:${handle}`);
  }
  return forms;
}

export function normalizeConversationKey(
  conversation: IMessageApprovalConversationKey,
): string | undefined {
  return enumerateConversationKeyForms(conversation)[0];
}

export function enumerateApprovalTargetKeys(params: {
  accountId: string;
  conversation: IMessageApprovalConversationKey;
  messageId: string;
}): string[] {
  const accountId = params.accountId.trim();
  const messageId = params.messageId.trim();
  if (!accountId || !messageId) {
    return [];
  }
  return enumerateConversationKeyForms(params.conversation).map(
    (form) => `${accountId}:${form}:${messageId}`,
  );
}

export function buildIMessageApprovalConversationKeyForTarget(
  to: string,
): IMessageApprovalConversationKey | null {
  try {
    const target = parseIMessageTarget(to);
    if (target.kind !== "handle") {
      return chatContextFromIMessageTarget(target);
    }
    const handle = normalizeIMessageHandle(target.to);
    return handle ? { handle } : null;
  } catch {
    return null;
  }
}

export function buildIMessageApprovalConversationKeyForInbound(
  message: IMessagePayload,
  actorHandle: string,
): IMessageApprovalConversationKey {
  return {
    ...(message.chat_guid?.trim() ? { chatGuid: message.chat_guid.trim() } : {}),
    ...(message.chat_identifier?.trim() ? { chatIdentifier: message.chat_identifier.trim() } : {}),
    ...(chatIdToKeyValue(message.chat_id ?? undefined)
      ? { chatId: message.chat_id as number }
      : {}),
    ...(message.is_group
      ? {}
      : {
          handle:
            (message.is_from_me === true &&
              normalizeIMessageHandle(message.chat_identifier ?? "")) ||
            actorHandle,
        }),
  };
}

export function resolveIMessageApprovalControlActor(message: IMessagePayload): string {
  const sender = normalizeIMessageHandle(message.sender ?? "");
  const destination = normalizeIMessageHandle(message.destination_caller_id ?? "");
  if (message.is_from_me !== true) {
    return sender === destination ? "" : sender;
  }
  if (destination || message.is_group === true) {
    return destination || sender;
  }
  const peer = normalizeIMessageHandle(message.chat_identifier ?? "");
  const senderIsDistinctFromPeer = Boolean(peer) && sender !== peer;
  return senderIsDistinctFromPeer ? sender : "";
}
