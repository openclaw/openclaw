import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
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
import type { OutboundDeliveryResult } from "./deliver-types.js";
import type { PreparedOutboundBatch } from "./prepared-batch.js";
import type { OutboundSessionContext } from "./session-context.js";

const log = createSubsystemLogger("outbound/message-sent-hook");

export type MessageSentEvent = NonNullable<Parameters<typeof toPluginMessageSentEvent>[1]> & {
  results?: readonly OutboundDeliveryResult[];
  success: boolean;
  content: string;
  error?: string;
  messageId?: string;
};

function resolveHookReceipt(event: MessageSentEvent) {
  if (!event.results?.length) {
    return event.receipt;
  }
  const reported = createMessageReceiptFromOutboundResults({ results: event.results });
  if (!event.receipt) {
    return reported;
  }
  const positions = new Map(reported.parts.map((part, index) => [part.platformMessageId, index]));
  for (const part of event.receipt.parts) {
    const index = positions.get(part.platformMessageId);
    if (index === undefined) {
      reported.parts.push(part);
      continue;
    }
    positions.delete(part.platformMessageId);
    const previous = reported.parts[index];
    if (
      part.messageIdSource === "local" ||
      (previous?.kind === "unknown" && previous.messageIdSource !== "local")
    ) {
      reported.parts[index] = part;
    }
  }
  return {
    platformMessageIds: [...reported.platformMessageIds, ...event.receipt.platformMessageIds],
    parts: reported.parts.map(({ platformMessageId, kind, messageIdSource }, index) => ({
      platformMessageId,
      kind,
      messageIdSource,
      index,
    })),
  };
}

export function createMessageSentEmitter(params: {
  hookRunner: ReturnType<typeof getGlobalHookRunner>;
  channel: string;
  to: string;
  accountId?: string;
  sessionKeyForInternalHooks?: string;
  runId?: string;
  queue?: { deliveryId: string; attemptNumber: number };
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
      const sent = toPluginMessageSentEvent(canonical, {
        ...event,
        receipt: resolveHookReceipt(event),
      });
      fireAndForgetHook(
        params.hookRunner!.runMessageSent(
          { ...sent, ...params.queue },
          toPluginMessageContext(canonical),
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
  queue?: { deliveryId: string; attemptNumber: number },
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
      queue,
      logPrefix,
    }),
    sessionKeyForInternalHooks,
  };
}
