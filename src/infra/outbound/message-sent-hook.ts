import { fireAndForgetHook } from "../../hooks/fire-and-forget.js";
import { createInternalHookEvent, triggerInternalHook } from "../../hooks/internal-hooks.js";
import {
  buildCanonicalSentMessageHookContext,
  toInternalMessageSentContext,
  toPluginMessageContext,
  toPluginMessageSentEvent,
} from "../../hooks/message-hook-mappers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type { PreparedOutboundBatch } from "./prepared-batch.js";
import type { OutboundSessionContext } from "./session-context.js";

const log = createSubsystemLogger("outbound/message-sent-hook");

export type MessageSentEvent = {
  success: boolean;
  content: string;
  error?: string;
  messageId?: string;
};

export function createMessageSentEmitter(params: {
  hookRunner: ReturnType<typeof getGlobalHookRunner>;
  channel: string;
  to: string;
  accountId?: string;
  sessionKeyForInternalHooks?: string;
  runId?: string;
  isGroup?: boolean;
  groupId?: string;
  logPrefix: string;
}): { emitMessageSent: (event: MessageSentEvent) => void; hasMessageSentHooks: boolean } {
  const hasMessageSentHooks = params.hookRunner?.hasHooks("message_sent") ?? false;
  const canEmitInternalHook = Boolean(params.sessionKeyForInternalHooks);
  const warn = (message: string) => log.warn(message);
  const emitMessageSent = (event: MessageSentEvent) => {
    if (!hasMessageSentHooks && !canEmitInternalHook) {
      return;
    }
    const canonical = buildCanonicalSentMessageHookContext({
      to: params.to,
      content: event.content,
      success: event.success,
      error: event.error,
      channelId: params.channel,
      accountId: params.accountId,
      conversationId: params.to,
      sessionKey: params.sessionKeyForInternalHooks,
      runId: params.runId,
      messageId: event.messageId,
      isGroup: params.isGroup,
      groupId: params.groupId,
    });
    if (hasMessageSentHooks) {
      fireAndForgetHook(
        Promise.resolve(
          params.hookRunner!.runMessageSent(
            toPluginMessageSentEvent(canonical),
            toPluginMessageContext(canonical),
          ),
        ),
        `${params.logPrefix}: message_sent plugin hook failed`,
        warn,
      );
    }
    if (!canEmitInternalHook) {
      return;
    }
    fireAndForgetHook(
      triggerInternalHook(
        createInternalHookEvent(
          "message",
          "sent",
          params.sessionKeyForInternalHooks!,
          toInternalMessageSentContext(canonical),
        ),
      ),
      `${params.logPrefix}: message:sent internal hook failed`,
      warn,
    );
  };
  return { emitMessageSent, hasMessageSentHooks };
}

export function createOutboundMessageSentEmitter(
  params: {
    channel: string;
    to: string;
    accountId?: string;
    session?: OutboundSessionContext;
    preparedBatch?: PreparedOutboundBatch;
  },
  logPrefix: string,
) {
  const sessionKeyForInternalHooks = params.session?.key;
  return {
    ...createMessageSentEmitter({
      hookRunner: getGlobalHookRunner(),
      channel: params.channel,
      to: params.to,
      accountId: params.accountId,
      sessionKeyForInternalHooks,
      isGroup: params.session?.conversationType === "group",
      runId: params.preparedBatch?.runId,
      logPrefix,
    }),
    sessionKeyForInternalHooks,
  };
}

export type EmitChannelMessageSentHookParams = {
  channel: string;
  to: string;
  content: string;
  success: boolean;
  error?: string;
  messageId?: string;
  accountId?: string | null;
  /** Optional canonical session key. When set, the internal `message:sent` hook fires too. */
  sessionKeyForInternalHooks?: string;
  runId?: string;
  isGroup?: boolean;
  groupId?: string;
  logPrefix?: string;
};

/** Emits plugin `message_sent` and optional internal `message:sent` hooks for a single channel send. */
export function emitChannelMessageSentHooks(params: EmitChannelMessageSentHookParams): void {
  createMessageSentEmitter({
    hookRunner: getGlobalHookRunner(),
    channel: params.channel,
    to: params.to,
    accountId: params.accountId ?? undefined,
    sessionKeyForInternalHooks: params.sessionKeyForInternalHooks,
    runId: params.runId,
    isGroup: params.isGroup,
    groupId: params.groupId,
    logPrefix: params.logPrefix ?? params.channel,
  }).emitMessageSent({
    content: params.content,
    success: params.success,
    error: params.error,
    messageId: params.messageId,
  });
}
