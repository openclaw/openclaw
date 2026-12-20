import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  createMessageReceiptFromOutboundResults,
  type MessageReceiptPartKind,
} from "openclaw/plugin-sdk/channel-outbound";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  extractTelegramForumFlag,
  resolveTelegramForumThreadId,
  resolveTelegramMessageForumFlagHint,
  type TelegramThreadSpec,
} from "./bot/helpers.js";
import {
  recordOutboundMessageForPromptContext,
  type TelegramOutboundPromptContextMessage,
} from "./outbound-message-context.js";
import {
  assertTelegramProviderThread,
  resolveTelegramWritebackTarget,
  resolveTelegramProviderObservedThreadId,
} from "./provider-thread-proof.js";
import { buildTelegramThreadReplyParams } from "./reply-parameters.js";
import {
  createRequestWithChatNotFound,
  createTelegramNonIdempotentRequestWithDiag,
  createTelegramRequestWithDiag,
  normalizeMessageId,
  resolveTelegramChatTarget,
  resolveTelegramMessageIdOrThrow,
  withTelegramApiContext,
  type TelegramActionTopic,
  type TelegramApiContext,
} from "./send-context.js";
import type {
  TelegramMessageActionOpts,
  TelegramSendOpts,
  TelegramSendResult,
} from "./send-message-types.js";
import { recordSentMessage } from "./sent-message-cache.js";
import {
  matchesTelegramTopicAddress,
  parseTelegramTarget,
  resolveTelegramTargetChatType,
} from "./targets.js";
import { resolveTelegramSendThreadSpec } from "./thread-spec.js";

type PreparedTelegramOutbound = {
  requestedTo?: string;
  requestedThreadId?: number;
  chatId: string;
  threadSpec?: ReturnType<typeof resolveTelegramSendThreadSpec>;
  promptThread: Pick<
    Parameters<typeof recordOutboundMessageForPromptContext>[0],
    "contextThread" | "successfulSendThread"
  >;
  persistTarget: Awaited<ReturnType<typeof resolveTelegramChatTarget>>["persist"];
  threadParams: ReturnType<typeof buildTelegramThreadReplyParams>;
  request: ReturnType<typeof createTelegramRequestWithDiag>;
};

type TelegramMessageActionContext<T> = TelegramApiContext & {
  chatId: string;
  request: ReturnType<typeof createTelegramRequestWithDiag>;
} & (T extends string | number ? { messageId: number } : { messageId?: undefined });

export function withTelegramMessageAction<T, TMessageId extends string | number | undefined>(
  to: string | number,
  messageIdInput: TMessageId,
  opts: TelegramMessageActionOpts & { topicTarget?: TelegramActionTopic },
  operation: (context: TelegramMessageActionContext<TMessageId>) => Promise<T>,
  shouldRetry?: (error: unknown) => boolean,
  writeback: "confirmed" | "skip" = "confirmed",
): Promise<T> {
  return withTelegramApiContext(opts, async (context) => {
    const { cfg } = context;
    const rawTarget = String(to);
    const { chatId, persist } = await resolveTelegramChatTarget(context, {
      target: parseTelegramTarget(rawTarget),
      persistTarget: rawTarget,
      verbose: opts.verbose,
      gatewayClientScopes: opts.gatewayClientScopes,
    });
    const runRequest = createTelegramRequestWithDiag({
      cfg,
      retry: opts.retry,
      verbose: opts.verbose,
      shouldRetry,
    });
    const messageId = messageIdInput === undefined ? undefined : normalizeMessageId(messageIdInput);
    const request: typeof runRequest = async (fn, label, options) => {
      const result = await runRequest(fn, label, options);
      if (result === true) {
        await persist({
          chatId,
          messageThreadId: opts.topicTarget ? messageId : undefined,
        });
      } else if (isRecord(result) && isRecord(result.chat)) {
        const id = String(result.chat.id);
        const inbox = result.direct_messages_topic;
        if (isRecord(inbox) && typeof inbox.topic_id === "number") {
          await persist({ chatId: id, directMessagesTopicId: inbox.topic_id });
        } else if (result.chat.is_direct_messages !== true) {
          const topic = result.is_topic_message === true;
          const threadId =
            typeof result.message_thread_id === "number" ? result.message_thread_id : undefined;
          const messageThreadId =
            result.chat.type === "supergroup"
              ? resolveTelegramForumThreadId({
                  isForum: resolveTelegramMessageForumFlagHint({
                    chatType: result.chat.type,
                    isForum: extractTelegramForumFlag(result.chat),
                    isTopicMessage: topic,
                  }),
                  messageThreadId: threadId,
                })
              : topic
                ? threadId
                : undefined;
          await persist({ chatId: id, messageThreadId });
        }
      }
      return result;
    };
    return operation({
      ...context,
      chatId,
      ...(messageId !== undefined ? { messageId } : {}),
      request: writeback === "skip" ? runRequest : request,
    } as TelegramMessageActionContext<TMessageId>);
  });
}

export function resolveTelegramMessageEffectParams(
  chatId: string,
  messageEffectId: string | undefined,
): { message_effect_id: string } | undefined {
  if (!messageEffectId) {
    return undefined;
  }
  if (resolveTelegramTargetChatType(chatId) !== "direct") {
    return undefined;
  }
  return { message_effect_id: messageEffectId };
}

export function buildTelegramProviderDeliveryResult(params: {
  message: TelegramOutboundPromptContextMessage;
  messageId: string | number;
  fallbackChatId: string | number;
  requestedTo?: string;
  requestedThreadId?: number;
  successfulSendThread?: TelegramThreadSpec;
  acceptedReplyToMessageId?: number | null;
  kind?: MessageReceiptPartKind;
  meta?: TelegramSendResult["meta"];
}): TelegramSendResult {
  const messageId = String(params.messageId);
  const chatId = String(params.message.chat?.id ?? params.fallbackChatId);
  const providerThreadId = resolveTelegramProviderObservedThreadId({
    message: params.message,
    successfulSendThread: params.successfulSendThread,
  });
  const receipt =
    providerThreadId !== undefined || params.acceptedReplyToMessageId !== undefined
      ? createMessageReceiptFromOutboundResults({
          results: [{ messageId, chatId }],
          kind: params.kind,
          threadId: providerThreadId?.toString(),
          replyToId: params.acceptedReplyToMessageId?.toString(),
        })
      : undefined;
  if (receipt && params.acceptedReplyToMessageId === null) {
    for (const part of receipt.parts) {
      part.nativeReplyAbsent = true;
    }
  }
  const meta =
    params.requestedTo !== undefined
      ? Object.assign(params.meta ?? {}, {
          telegramPreparedRoute: Object.freeze({
            requestedTo: params.requestedTo,
            requestedThreadId: params.requestedThreadId,
            chatId: String(params.fallbackChatId),
            threadId: params.successfulSendThread?.id,
            threadScope: params.successfulSendThread?.scope,
          }),
        })
      : params.meta;
  return {
    messageId,
    chatId,
    ...(receipt ? { receipt } : {}),
    ...(meta ? { meta } : {}),
  };
}

export async function reportTelegramProviderDelivery(
  params: Parameters<typeof buildTelegramProviderDeliveryResult>[0] & {
    persistTarget?: PreparedTelegramOutbound["persistTarget"];
    onPrepared?: (delivery: TelegramSendResult) => void;
    onDeliveryResult?: TelegramSendOpts["onDeliveryResult"];
  },
): Promise<TelegramSendResult> {
  const delivery = buildTelegramProviderDeliveryResult(params);
  const confirmed = resolveTelegramWritebackTarget(params);
  params.onPrepared?.(delivery);
  let mismatch: Error | undefined;
  try {
    assertTelegramProviderThread({
      message: params.message,
      successfulSendThread: params.successfulSendThread,
    });
  } catch (error) {
    mismatch = createChannelPartialDeliveryError(error, {
      messageIds: [delivery.messageId],
      ...(delivery.receipt ? { receipt: delivery.receipt } : {}),
      visibleReplySent: true,
    });
  }
  try {
    await params.onDeliveryResult?.(delivery);
  } finally {
    if (!mismatch && confirmed) {
      await params.persistTarget?.(confirmed);
    }
  }
  if (mismatch) {
    throw mismatch;
  }
  return delivery;
}

export async function prepareTelegramOutbound(params: {
  to: string | number;
  context: TelegramApiContext;
  opts: Pick<TelegramSendOpts, "verbose" | "retry" | "gatewayClientScopes">;
  thread?: {
    messageThreadId?: number;
    directMessagesTopicId?: number;
    replyToMessageId?: number;
    replyQuoteText?: string;
    replyQuotePosition?: number;
    replyQuoteEntities?: unknown[];
    useReplyIdAsQuoteSource?: boolean;
  };
  useApiErrorLogging?: boolean;
  wrapChatNotFound?: boolean;
}): Promise<PreparedTelegramOutbound> {
  const { cfg } = params.context;
  const rawTarget = String(params.to);
  const target = parseTelegramTarget(rawTarget);
  const threadSpec = params.thread
    ? resolveTelegramSendThreadSpec({
        targetMessageThreadId: target.messageThreadId,
        targetDirectMessagesTopicId:
          params.thread.directMessagesTopicId ?? target.directMessagesTopicId,
        messageThreadId: params.thread.messageThreadId,
        chatType: target.chatType,
      })
    : undefined;
  const { chatId, persist } = await resolveTelegramChatTarget(params.context, {
    target,
    persistTarget: rawTarget,
    verbose: params.opts.verbose,
    gatewayClientScopes: params.opts.gatewayClientScopes,
  });
  const threadParams = buildTelegramThreadReplyParams({
    ...params.thread,
    thread: threadSpec,
  });
  const requestWithDiag = createTelegramNonIdempotentRequestWithDiag({
    cfg,
    retry: params.opts.retry,
    verbose: params.opts.verbose,
    useApiErrorLogging: params.useApiErrorLogging,
  });
  return {
    persistTarget: persist,
    requestedTo: rawTarget,
    requestedThreadId: params.thread?.messageThreadId,
    chatId,
    threadSpec,
    promptThread: matchesTelegramTopicAddress(target, threadSpec?.id)
      ? { successfulSendThread: threadSpec }
      : { contextThread: threadSpec },
    threadParams,
    request:
      params.wrapChatNotFound === false
        ? requestWithDiag
        : createRequestWithChatNotFound({ requestWithDiag, chatId, input: rawTarget }),
  };
}

export async function finalizeTelegramOutbound(params: {
  context: TelegramApiContext;
  prepared: Pick<
    PreparedTelegramOutbound,
    "chatId" | "threadSpec" | "promptThread" | "requestedTo" | "requestedThreadId" | "persistTarget"
  >;
  result: Parameters<typeof recordOutboundMessageForPromptContext>[0]["message"];
  resultContext: string;
  botUserId?: number;
  text?: string;
  messageThreadId?: number;
  promptContextProjectionPlan?: TelegramSendOpts["promptContextProjectionPlan"];
  onDeliveryResult?: TelegramSendOpts["onDeliveryResult"];
}): Promise<TelegramSendResult> {
  const { cfg, account, ownerAgentId } = params.context;
  const messageId = resolveTelegramMessageIdOrThrow(params.result, params.resultContext);
  await recordSentMessage(params.prepared.chatId, messageId, cfg, {
    accountId: account.accountId,
    agentId: ownerAgentId,
  });
  const resultIds = await reportTelegramProviderDelivery({
    message: params.result,
    messageId,
    fallbackChatId: params.prepared.chatId,
    persistTarget: params.prepared.persistTarget,
    requestedTo: params.prepared.requestedTo,
    requestedThreadId: params.prepared.requestedThreadId,
    successfulSendThread: params.prepared.threadSpec,
    onDeliveryResult: params.onDeliveryResult,
  });
  const projection = params.promptContextProjectionPlan?.cursor.take(
    params.promptContextProjectionPlan.finalPart,
  );
  try {
    const recorded = await recordOutboundMessageForPromptContext({
      cfg,
      ownerAgentId,
      account,
      botUserId: params.botUserId,
      chatId: params.prepared.chatId,
      message: params.result,
      messageId,
      text: params.text,
      messageThreadId: params.messageThreadId ?? params.prepared.threadSpec?.id,
      ...params.prepared.promptThread,
      promptContextProjection: projection,
    });
    if (projection && !recorded) {
      params.promptContextProjectionPlan?.cursor.invalidate();
    }
  } catch (error) {
    params.promptContextProjectionPlan?.cursor.invalidate();
    throw createChannelPartialDeliveryError(error, {
      messageIds: [resultIds.messageId],
      ...(resultIds.receipt ? { receipt: resultIds.receipt } : {}),
      visibleReplySent: true,
    });
  }
  recordChannelActivity({
    channel: "telegram",
    accountId: account.accountId,
    direction: "outbound",
  });
  return resultIds;
}
