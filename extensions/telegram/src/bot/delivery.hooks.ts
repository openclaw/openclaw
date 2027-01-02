import { getGroupThreadDeliverySession } from "openclaw/plugin-sdk/channel-inbound";
import {
  buildCanonicalSentMessageHookContext,
  createInternalHookEvent,
  deriveInboundMessageHookContext,
  fireAndForgetHook,
  toInternalMessageSentContext,
  toPluginMessageContext,
  toPluginMessageSentEvent,
  triggerInternalHook,
} from "openclaw/plugin-sdk/hook-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import { copyReplyPayloadMetadata, type ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import type { FinalizedMsgContext } from "openclaw/plugin-sdk/reply-runtime";

export async function filterTelegramQuestionContext(
  payload: ReplyPayload,
  ctx: FinalizedMsgContext,
  runId: string | undefined,
): Promise<ReplyPayload | null> {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("reply_payload_sending")) {
    return payload;
  }
  const canonical = deriveInboundMessageHookContext(ctx);
  const sessionKey = getGroupThreadDeliverySession()?.sessionKey ?? canonical.sessionKey;
  const result = await hookRunner.runReplyPayloadSending(
    { payload, kind: "tool", channel: ctx.Surface ?? ctx.Provider, sessionKey, runId },
    { ...toPluginMessageContext(canonical), sessionKey, runId },
  );
  return result?.cancel ? null : copyReplyPayloadMetadata(payload, result?.payload ?? payload);
}

type EmitMessageSentHookParams = {
  runId?: string;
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
  const hookRunner = getGlobalHookRunner();
  const enabled = hookRunner?.hasHooks("message_sent") ?? false;
  if (!enabled && !params.sessionKeyForInternalHooks) {
    return;
  }
  const canonical = buildCanonicalSentMessageHookContext({
    to: params.chatId,
    content: params.content,
    success: params.success,
    error: params.error,
    channelId: "telegram",
    accountId: params.accountId,
    conversationId: params.chatId,
    sessionKey: params.sessionKeyForInternalHooks,
    runId: params.runId,
    messageId: typeof params.messageId === "number" ? String(params.messageId) : undefined,
    isGroup: params.isGroup,
    groupId: params.groupId,
  });
  if (enabled) {
    fireAndForgetHook(
      Promise.resolve(
        hookRunner!.runMessageSent(
          toPluginMessageSentEvent(canonical),
          toPluginMessageContext(canonical),
        ),
      ),
      "telegram: message_sent plugin hook failed",
    );
  }
  if (params.sessionKeyForInternalHooks) {
    fireAndForgetHook(
      triggerInternalHook(
        createInternalHookEvent(
          "message",
          "sent",
          params.sessionKeyForInternalHooks,
          toInternalMessageSentContext(canonical),
        ),
      ),
      "telegram: message:sent internal hook failed",
    );
  }
}
