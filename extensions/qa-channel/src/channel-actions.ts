import { jsonResult, readStringParam } from "openclaw/plugin-sdk/channel-actions";
import type {
  ChannelMessageActionAdapter,
  ChannelMessageActionName,
} from "openclaw/plugin-sdk/channel-contract";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import { extractToolSend } from "openclaw/plugin-sdk/tool-send";
import { Type } from "typebox";
import { resolveQaChannelAccount } from "./accounts.js";
import {
  buildQaTarget,
  createQaBusThread,
  deleteQaBusMessage,
  editQaBusMessage,
  parseQaTarget,
  reactToQaBusMessage,
  readQaBusMessage,
  resolveQaTargetThread,
  searchQaBusMessages,
  sendQaBusMessage,
  type QaBusMessage,
} from "./bus-client.js";
import { QA_CHANNEL_ID } from "./channel-base.js";
import { collectQaMediaUrls, sendQaChannelMediaBatch } from "./outbound.js";
import type { CoreConfig } from "./types.js";

function listQaChannelActions(
  account: ReturnType<typeof resolveQaChannelAccount>,
): ChannelMessageActionName[] {
  if (!account.enabled || !account.configured) {
    return [];
  }
  const actions = new Set<ChannelMessageActionName>(["send"]);
  if (account.config.actions?.messages !== false) {
    actions.add("read");
    actions.add("edit");
    actions.add("delete");
  }
  if (account.config.actions?.reactions !== false) {
    actions.add("react");
    actions.add("reactions");
  }
  if (account.config.actions?.threads !== false) {
    actions.add("thread-create");
    actions.add("thread-reply");
  }
  if (account.config.actions?.search !== false) {
    actions.add("search");
  }
  return Array.from(actions);
}

function readQaSendText(params: Record<string, unknown>) {
  return (
    readStringParam(params, "message", { allowEmpty: true }) ??
    readStringParam(params, "text", { allowEmpty: true }) ??
    readStringParam(params, "content", { allowEmpty: true })
  );
}

function readQaSendTarget(
  params: Record<string, unknown>,
  defaultTo: "direct" | "channel" = "direct",
) {
  const target = readStringParam(params, "target");
  if (target) {
    return buildQaTarget(parseQaTarget(target, { defaultChatType: "channel" }));
  }
  const explicitTo = readStringParam(params, "to");
  if (explicitTo) {
    return buildQaTarget(parseQaTarget(explicitTo, { defaultChatType: defaultTo }));
  }
  const channelId = readStringParam(params, "channelId");
  if (channelId) {
    return buildQaTarget(parseQaTarget(channelId, { defaultChatType: "channel" }));
  }
  return undefined;
}

type QaMessageTarget = ReturnType<typeof readQaMessageTarget>;

function readQaMessageTarget(params: Record<string, unknown>, action: ChannelMessageActionName) {
  const rawTarget = readQaSendTarget(params);
  if (!rawTarget) {
    throw new Error(`qa-channel ${action} requires a target`);
  }
  const { target, threadId } = resolveQaActionTarget(rawTarget, params);
  return {
    conversationId: target.conversationId,
    conversationKind: target.chatType,
    threadId: threadId ?? null,
  };
}

function resolveQaActionTarget(target: string, params: Record<string, unknown>) {
  return resolveQaTargetThread({ target, threadId: readStringParam(params, "threadId") });
}

function readQaThreadReply(params: Record<string, unknown>) {
  // Tracking copies channelId into to. Bare reply destinations always name channels.
  const rawTarget = readQaSendTarget(params, "channel");
  if (!rawTarget) {
    return null;
  }
  const { target, threadId } = resolveQaActionTarget(rawTarget, params);
  return target.chatType === "channel" && threadId
    ? {
        to: buildQaTarget({ chatType: target.chatType, conversationId: target.conversationId }),
        threadId,
      }
    : null;
}

export function resolveQaThreadReplyTarget(params: { target: string; threadId?: string }) {
  const reply = readQaThreadReply(params);
  if (!reply) {
    throw new Error("Use thread:room/id or a channel target with --thread-id.");
  }
  return { target: reply.to, threadId: reply.threadId };
}

function assertQaMessageMatchesTarget(message: QaBusMessage, target: QaMessageTarget): void {
  if (
    message.conversation.id !== target.conversationId ||
    message.conversation.kind !== target.conversationKind ||
    (message.threadId ?? null) !== target.threadId
  ) {
    throw new Error("qa-channel message is not in the selected conversation");
  }
}

export const qaChannelMessageActions: ChannelMessageActionAdapter = {
  describeMessageTool: (context) => ({
    actions: listQaChannelActions(
      resolveQaChannelAccount({ cfg: context.cfg as CoreConfig, accountId: context.accountId }),
    ),
    capabilities: [],
    schema: {
      properties: {
        channelId: Type.Optional(Type.String()),
        threadId: Type.Optional(Type.String()),
        messageId: Type.Optional(Type.String()),
        emoji: Type.Optional(Type.String()),
        title: Type.Optional(Type.String({ description: "Deprecated alias for threadName." })),
        query: Type.Optional(Type.String()),
      },
    },
  }),
  messageActionTargetAliases: {
    edit: {
      aliases: ["messageId"],
      deliveryTargetAliases: [],
    },
  },
  extractToolSend: ({ args }: { args: Record<string, unknown> }) => {
    const action = typeof args.action === "string" ? args.action.trim() : "";
    if (action === "sendMessage") {
      return extractToolSend(args, "sendMessage") ?? null;
    }
    // Completion also tracks rejected calls. Only dispatch should surface address errors.
    try {
      if (action === "send") {
        const to = readQaSendTarget(args);
        return to ? { to, threadId: resolveQaActionTarget(to, args).threadId } : null;
      }
      return action === "thread-reply" ? readQaThreadReply(args) : null;
    } catch {
      return null;
    }
  },
  handleAction: async (context) => {
    const { action, cfg, accountId, params } = context;
    const coreCfg = cfg as CoreConfig;
    const account = resolveQaChannelAccount({ cfg: coreCfg, accountId });
    if (
      (action === "thread-create" || action === "thread-reply") &&
      !listQaChannelActions(account).includes(action)
    ) {
      throw new Error(`qa-channel ${action} is disabled for this account`);
    }
    const baseUrl = account.baseUrl;
    const readBoundMessage = async () => {
      const target = readQaMessageTarget(params, action);
      const { message } = await readQaBusMessage({
        baseUrl,
        accountId: account.accountId,
        messageId: readStringParam(params, "messageId", { required: true }),
      });
      assertQaMessageMatchesTarget(message, target);
      if (message.deleted) {
        throw new Error(`qa-channel message was deleted: ${message.id}`);
      }
      return message;
    };

    switch (action) {
      case "send": {
        const to = readQaSendTarget(params);
        const text = readQaSendText(params);
        if (!to || text === undefined) {
          throw new Error("qa-channel send requires to/target and message/text");
        }
        const resolved = resolveQaActionTarget(to, params);
        const parsed = resolved.target;
        const replyToId =
          readStringParam(params, "replyTo") ?? readStringParam(params, "replyToId");
        const mediaUrls = collectQaMediaUrls(
          readStringParam(params, "media"),
          ...(Array.isArray(params.mediaUrls) ? params.mediaUrls : []),
        );
        if (mediaUrls.length > 0) {
          const sent = await sendQaChannelMediaBatch({
            cfg: coreCfg,
            accountId: account.accountId,
            to,
            text,
            threadId: resolved.threadId,
            replyToId,
            mediaUrls,
            mediaAccess: context.mediaAccess,
            mediaLocalRoots: context.mediaLocalRoots,
            mediaReadFile: context.mediaReadFile,
          });
          return jsonResult({ messageId: sent.messageId, mediaUrls });
        }
        const { message } = await sendQaBusMessage({
          baseUrl,
          accountId: account.accountId,
          to: buildQaTarget({
            chatType: parsed.chatType,
            conversationId: parsed.conversationId,
          }),
          text,
          senderId: account.botUserId,
          senderName: account.botDisplayName,
          threadId: resolved.threadId,
          replyToId,
        });
        return jsonResult({ message });
      }
      case "thread-create": {
        const target = readQaMessageTarget(params, action);
        const title =
          readStringParam(params, "threadName") ?? readStringParam(params, "title") ?? "QA thread";
        if (target.conversationKind !== "channel" || target.threadId) {
          throw new Error("qa-channel thread-create requires a parent channel target");
        }
        const { thread } = await createQaBusThread({
          baseUrl,
          accountId: account.accountId,
          conversationId: target.conversationId,
          title,
          createdBy: account.botUserId,
        });
        return jsonResult({
          thread,
          target: buildQaTarget({
            chatType: target.conversationKind,
            conversationId: target.conversationId,
          }),
          threadId: thread.id,
        });
      }
      case "thread-reply": {
        const target = readQaThreadReply(params);
        const text = readStringParam(params, "message") ?? readStringParam(params, "text");
        if (!target || !text) {
          throw new Error(
            "qa-channel thread-reply requires a channel thread target and message/text",
          );
        }
        const { message } = await sendQaBusMessage({
          baseUrl,
          accountId: account.accountId,
          to: target.to,
          text,
          senderId: account.botUserId,
          senderName: account.botDisplayName,
          threadId: target.threadId,
        });
        return jsonResult({
          message,
          receipt: createMessageReceiptFromOutboundResults({
            results: [{ channel: QA_CHANNEL_ID, messageId: message.id }],
            threadId: target.threadId,
            kind: "text",
          }),
        });
      }
      case "react": {
        const messageId = readStringParam(params, "messageId");
        const emoji = readStringParam(params, "emoji");
        if (!messageId || !emoji) {
          throw new Error("qa-channel react requires messageId and emoji");
        }
        await readBoundMessage();
        const { message } = await reactToQaBusMessage({
          baseUrl,
          accountId: account.accountId,
          messageId,
          emoji,
          senderId: account.botUserId,
        });
        return jsonResult({ message });
      }
      case "reactions":
      case "read": {
        const messageId = readStringParam(params, "messageId");
        if (!messageId) {
          throw new Error(`qa-channel ${action} requires messageId`);
        }
        const message = await readBoundMessage();
        return jsonResult({ message });
      }
      case "edit": {
        const messageId = readStringParam(params, "messageId");
        const text = readStringParam(params, "message") ?? readStringParam(params, "text");
        if (!messageId || !text) {
          throw new Error("qa-channel edit requires messageId and message/text");
        }
        await readBoundMessage();
        const { message } = await editQaBusMessage({
          baseUrl,
          accountId: account.accountId,
          messageId,
          text,
        });
        return jsonResult({ message });
      }
      case "delete": {
        const messageId = readStringParam(params, "messageId");
        if (!messageId) {
          throw new Error("qa-channel delete requires messageId");
        }
        await readBoundMessage();
        const { message } = await deleteQaBusMessage({
          baseUrl,
          accountId: account.accountId,
          messageId,
        });
        return jsonResult({ message });
      }
      case "search": {
        const query = readStringParam(params, "query");
        const rawTarget = readQaSendTarget(params);
        const target = rawTarget ? readQaMessageTarget(params, action) : undefined;
        const threadId = readStringParam(params, "threadId");
        if (!target && threadId) {
          throw new Error("qa-channel search requires channelId when threadId is provided");
        }
        const { messages } = await searchQaBusMessages({
          baseUrl,
          input: {
            accountId: account.accountId,
            query,
            conversationId: target?.conversationId,
            conversationKind: target?.conversationKind,
            threadId: target ? target.threadId : undefined,
          },
        });
        return jsonResult({ messages });
      }
      default:
        throw new Error(`qa-channel action not implemented: ${action}`);
    }
  },
};
