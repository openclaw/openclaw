import {
  buildCanonicalSentMessageHookContext,
  createInternalHookEvent,
  fireAndForgetHook,
  toInternalMessageSentContext,
  toPluginMessageContext,
  toPluginMessageSentEvent,
  triggerInternalHook,
} from "openclaw/plugin-sdk/hook-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";

type EmitSlackMessageSentHookParams = Pick<
  Parameters<typeof buildCanonicalSentMessageHookContext>[0],
  "to" | "content" | "success" | "error" | "messageId" | "isGroup" | "groupId" | "runId"
> & {
  receipt?: NonNullable<Parameters<typeof toPluginMessageSentEvent>[1]>["receipt"];
  visibleReplySent?: boolean;
  sessionKeyForInternalHooks?: string;
  accountId?: string | null;
};

export function emitSlackMessageSentHooks(params: EmitSlackMessageSentHookParams): void {
  const hookRunner = getGlobalHookRunner();
  const enabled = hookRunner?.hasHooks("message_sent") ?? false;
  if (!enabled && !params.sessionKeyForInternalHooks) {
    return;
  }
  const canonical = buildCanonicalSentMessageHookContext({
    to: params.to,
    content: params.content,
    success: params.success,
    error: params.error,
    channelId: "slack",
    accountId: params.accountId ?? undefined,
    conversationId: params.to,
    sessionKey: params.sessionKeyForInternalHooks,
    runId: params.runId,
    messageId: params.messageId,
    isGroup: params.isGroup,
    groupId: params.groupId,
  });
  if (enabled) {
    fireAndForgetHook(
      Promise.resolve(
        hookRunner!.runMessageSent(
          toPluginMessageSentEvent(canonical, {
            receipt: params.receipt,
            ...(!params.success && params.visibleReplySent ? { outcome: "partial_failed" } : {}),
          }),
          toPluginMessageContext(canonical),
        ),
      ),
      "slack: message_sent plugin hook failed",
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
      "slack: message:sent internal hook failed",
    );
  }
}
