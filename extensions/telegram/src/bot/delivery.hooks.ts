import { emitChannelMessageSentHooks } from "openclaw/plugin-sdk/outbound-echo-runtime";

type EmitMessageSentHookParams = {
  sessionKeyForInternalHooks?: string;
  chatId: string;
  accountId?: string;
  content: string;
  success: boolean;
  error?: string;
  messageId?: number;
  isGroup?: boolean;
  groupId?: string;
};

export function emitTelegramMessageSentHooks(params: EmitMessageSentHookParams): void {
  emitChannelMessageSentHooks({
    channel: "telegram",
    to: params.chatId,
    accountId: params.accountId,
    content: params.content,
    success: params.success,
    error: params.error,
    messageId: typeof params.messageId === "number" ? String(params.messageId) : undefined,
    sessionKeyForInternalHooks: params.sessionKeyForInternalHooks,
    isGroup: params.isGroup,
    groupId: params.groupId,
  });
}
