import type { ChannelThreadingToolContext } from "openclaw/plugin-sdk/channel-contract";
import {
  buildChannelOutboundSessionRoute,
  buildThreadAwareOutboundSessionRoute,
  createChatChannelPlugin,
} from "openclaw/plugin-sdk/channel-core";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  createMessageReceiptFromOutboundResults,
  defineChannelMessageAdapter,
  type ChannelMessageSendPayloadContext,
} from "openclaw/plugin-sdk/channel-outbound";
import {
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import { DEFAULT_ACCOUNT_ID } from "./accounts.js";
import {
  buildQaTarget,
  normalizeQaTarget,
  parseQaTarget,
  resolveQaTargetThread,
} from "./bus-client.js";
import { qaChannelMessageActions, resolveQaThreadReplyTarget } from "./channel-actions.js";
import { createQaChannelPluginBase, QA_CHANNEL_ID, qaChannelRuntimeMeta } from "./channel-base.js";
import { startQaGatewayAccount } from "./gateway.js";
import {
  collectQaMediaUrls,
  sendQaChannelMedia,
  sendQaChannelMediaBatch,
  sendQaChannelText,
} from "./outbound.js";
import type { CoreConfig, ResolvedQaChannelAccount } from "./types.js";

const qaChannelStatus = createComputedAccountStatusAdapter<ResolvedQaChannelAccount>({
  defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID),
  buildChannelSummary: ({ snapshot }) => ({
    baseUrl: snapshot.baseUrl ?? "[missing]",
  }),
  resolveAccountSnapshot: ({ account }) => ({
    accountId: account.accountId,
    name: account.name,
    enabled: account.enabled,
    configured: account.configured,
    extra: {
      baseUrl: account.baseUrl || "[missing]",
      botUserId: account.botUserId,
    },
  }),
});

type QaChannelPayloadSendContext = Pick<
  ChannelMessageSendPayloadContext,
  | "cfg"
  | "to"
  | "text"
  | "payload"
  | "accountId"
  | "threadId"
  | "replyToId"
  | "mediaUrl"
  | "mediaAccess"
  | "mediaLocalRoots"
  | "mediaReadFile"
  | "signal"
  | "onPlatformSendDispatch"
  | "assertDirectAdapterHandoff"
>;

function createQaChannelMessageReceipt(
  ctx: Pick<QaChannelPayloadSendContext, "replyToId" | "threadId" | "to">,
  messageId: string,
  kind: "media" | "text",
) {
  const { threadId } = resolveQaTargetThread({ target: ctx.to, threadId: ctx.threadId });
  return createMessageReceiptFromOutboundResults({
    results: [{ channel: QA_CHANNEL_ID, messageId }],
    threadId,
    replyToId: ctx.replyToId ?? undefined,
    kind,
  });
}

async function sendQaChannelMessagePayload(
  ctx: QaChannelPayloadSendContext,
  mediaUrls = collectQaMediaUrls(
    ctx.mediaUrl,
    ctx.payload.mediaUrl,
    ...(ctx.payload.mediaUrls ?? []),
  ),
) {
  const text = ctx.payload.text ?? ctx.text;
  const params = {
    cfg: ctx.cfg as CoreConfig,
    accountId: ctx.accountId,
    to: ctx.to,
    text,
    isError: ctx.payload.isError,
    threadId: ctx.threadId,
    replyToId: ctx.replyToId,
    signal: ctx.signal,
    onPlatformSendDispatch: ctx.onPlatformSendDispatch,
    assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff,
  };
  const result =
    mediaUrls.length === 0
      ? await sendQaChannelText(params)
      : await sendQaChannelMediaBatch({
          ...params,
          mediaUrls,
          mediaAccess: ctx.mediaAccess,
          mediaLocalRoots: ctx.mediaLocalRoots,
          mediaReadFile: ctx.mediaReadFile,
        });
  return {
    messageId: result.messageId,
    receipt: createQaChannelMessageReceipt(
      ctx,
      result.messageId,
      mediaUrls.length > 0 ? "media" : "text",
    ),
  };
}

const qaChannelMessageAdapter = defineChannelMessageAdapter({
  id: QA_CHANNEL_ID,
  durableFinal: {
    capabilities: {
      text: true,
      media: true,
      payload: true,
      replyTo: true,
      thread: true,
      messageSendingHooks: true,
    },
  },
  send: {
    payload: sendQaChannelMessagePayload,
    text: (ctx) => sendQaChannelMessagePayload({ ...ctx, payload: {} }, []),
    media: (ctx) => sendQaChannelMessagePayload({ ...ctx, payload: {} }, [ctx.mediaUrl]),
  },
});

const qaChannelPluginBase = createQaChannelPluginBase();

function matchingQaToolTarget(target: string, toolContext: ChannelThreadingToolContext) {
  const currentTarget = toolContext.currentChannelId || toolContext.currentMessagingTarget;
  if (
    !currentTarget ||
    (toolContext.currentChannelProvider && toolContext.currentChannelProvider !== QA_CHANNEL_ID)
  ) {
    return undefined;
  }
  try {
    const requested = parseQaTarget(target, { defaultChatType: "channel" });
    const current = parseQaTarget(currentTarget, {
      defaultChatType: toolContext.currentChatType ?? requested.chatType,
    });
    return current.chatType === requested.chatType &&
      current.conversationId === requested.conversationId &&
      (!requested.threadId ||
        requested.threadId === (toolContext.currentThreadTs ?? current.threadId))
      ? requested
      : undefined;
  } catch {
    return undefined;
  }
}

export const qaChannelPlugin: ChannelPlugin<ResolvedQaChannelAccount> = createChatChannelPlugin({
  base: {
    ...qaChannelPluginBase,
    capabilities: { ...qaChannelPluginBase.capabilities, media: true },
    agentPrompt: { questionInputMode: "buttons" },
    messaging: {
      normalizeTarget: normalizeQaTarget,
      inferTargetChatType: ({ to }) => parseQaTarget(to).chatType,
      targetResolver: {
        looksLikeId: (raw) => raw.trim().length > 0,
        hint: "<dm:user|channel:room|group:room|thread:room/thread>",
      },
      resolveOutboundSessionRoute: ({
        cfg,
        agentId,
        accountId,
        target,
        replyToId,
        threadId,
        currentSessionKey,
      }) => {
        const resolved = resolveQaTargetThread({ target, threadId });
        const parsed = resolved.target;
        const baseTarget = buildQaTarget({
          chatType: parsed.chatType,
          conversationId: parsed.conversationId,
        });
        const baseRoute = buildChannelOutboundSessionRoute({
          cfg,
          agentId,
          channel: QA_CHANNEL_ID,
          accountId,
          recipientSessionExact: true,
          peer: {
            kind: parsed.chatType,
            id: baseTarget,
          },
          chatType: parsed.chatType,
          from: `${QA_CHANNEL_ID}:${accountId ?? DEFAULT_ACCOUNT_ID}`,
          to: baseTarget,
        });
        return buildThreadAwareOutboundSessionRoute({
          route: baseRoute,
          replyToId: resolved.threadId === undefined ? replyToId : undefined,
          threadId: resolved.threadId,
          currentSessionKey,
          canRecoverCurrentThread: ({ route }) =>
            route.chatType !== "direct" || (cfg.session?.dmScope ?? "main") !== "main",
        });
      },
      resolveSessionConversation: ({ rawId }) => {
        const parsed = parseQaTarget(rawId);
        if (parsed.chatType === "direct") {
          return null;
        }
        return {
          id: parsed.conversationId,
          threadId: parsed.threadId,
          baseConversationId: parsed.conversationId,
          parentConversationCandidates: [parsed.conversationId],
        };
      },
    },
    conversationBindings: {
      resolveConversationRef: ({ conversationId }) => {
        const target = parseQaTarget(conversationId);
        if (target.chatType !== "channel" || !target.threadId) {
          return null;
        }
        return {
          conversationId: buildQaTarget(target),
          parentConversationId: buildQaTarget({
            chatType: target.chatType,
            conversationId: target.conversationId,
          }),
        };
      },
    },
    status: qaChannelStatus,
    gateway: {
      startAccount: (ctx) => startQaGatewayAccount(QA_CHANNEL_ID, qaChannelRuntimeMeta.label, ctx),
    },
    threading: {
      threadAddressing: "address",
      operations: {
        create: "thread-create",
        reply: { action: "thread-reply", resolveTarget: resolveQaThreadReplyTarget },
      },
      resolveCurrentChannelId: ({ action, to, threadId }) => {
        if (threadId == null) {
          return undefined;
        }
        const { target, threadId: id } = resolveQaTargetThread({
          target: to,
          threadId,
          defaultChatType: action === "thread-reply" ? "channel" : "direct",
        });
        if (
          target.chatType !== "channel" ||
          !id ||
          target.conversationId.includes("/") ||
          id.includes("/")
        ) {
          return undefined;
        }
        return buildQaTarget({ ...target, threadId: id });
      },
      resolveReplyTransport: ({
        currentMessageId,
        replyToId,
        replyToIsExplicit,
        replyDelivery,
      }) => {
        if (
          !currentMessageId ||
          replyToId !== undefined ||
          replyToIsExplicit ||
          (replyDelivery && replyDelivery.replyToMode !== "all")
        ) {
          return null;
        }
        return { replyToId: currentMessageId };
      },
      matchesToolContextTarget: ({ target, toolContext }) =>
        Boolean(matchingQaToolTarget(target, toolContext)),
      resolveAutoThreadId: ({ to, toolContext }) => {
        if (!toolContext?.currentThreadTs) {
          return undefined;
        }
        const matched = matchingQaToolTarget(to, toolContext);
        return matched && !matched.threadId ? toolContext.currentThreadTs : undefined;
      },
      buildToolContext: ({ context, hasRepliedRef }) => {
        const currentMessagingTarget = context.To?.trim() || undefined;
        const chatType =
          context.ChatType === "direct" ||
          context.ChatType === "group" ||
          context.ChatType === "channel"
            ? context.ChatType
            : undefined;
        const parsedTarget = currentMessagingTarget
          ? parseQaTarget(currentMessagingTarget, {
              defaultChatType: chatType ?? "channel",
            })
          : undefined;
        const nativeChannelId = context.NativeChannelId?.trim() || undefined;
        const currentThreadTs =
          context.MessageThreadId != null
            ? String(context.MessageThreadId)
            : parsedTarget?.threadId;
        return {
          currentChannelId: parsedTarget
            ? buildQaTarget({
                chatType: parsedTarget.chatType,
                conversationId: nativeChannelId || parsedTarget.conversationId,
              })
            : nativeChannelId,
          currentChatType: chatType ?? parsedTarget?.chatType,
          currentMessagingTarget,
          currentThreadTs,
          ...(currentThreadTs ? { replyToMode: "all" as const } : {}),
          hasRepliedRef,
        };
      },
    },
    actions: qaChannelMessageActions,
    message: qaChannelMessageAdapter,
  },
  outbound: {
    base: {
      deliveryMode: "direct",
      sendTextOnlyErrorPayloads: true,
      sendPayload: async (ctx) => {
        const result = await sendQaChannelMessagePayload(ctx);
        return { channel: QA_CHANNEL_ID, messageId: result.messageId };
      },
    },
    attachedResults: {
      channel: QA_CHANNEL_ID,
      sendText: async (ctx) => await sendQaChannelText({ ...ctx, cfg: ctx.cfg as CoreConfig }),
      sendMedia: async (ctx) => {
        if (!ctx.mediaUrl) {
          throw new Error("QA channel media send requires mediaUrl");
        }
        return await sendQaChannelMedia({
          ...ctx,
          cfg: ctx.cfg as CoreConfig,
          mediaUrl: ctx.mediaUrl,
        });
      },
    },
  },
});
