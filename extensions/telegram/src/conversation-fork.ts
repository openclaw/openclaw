import { isDeepStrictEqual } from "node:util";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { getSessionBindingService } from "openclaw/plugin-sdk/session-binding-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  listTelegramAccountIds,
  mergeTelegramAccountConfig,
  telegramTopicCreationBlock,
} from "./accounts.js";
import { telegramApiEndpointId } from "./api-root.js";
import { markdownCodeFence } from "./markdown-fence.js";
import { loadTelegramSendModule } from "./send-runtime.js";
import { parseTelegramTarget } from "./targets.js";
import { getTelegramThreadBindingManager } from "./thread-bindings.js";
import { resolveTelegramAccountBotId } from "./token.js";
import {
  buildTelegramConversationId,
  parseTelegramTopicConversation,
} from "./topic-conversation.js";
import { telegramForumLinkId } from "./topic-links.js";

type PrepareFork = NonNullable<NonNullable<ChannelPlugin["conversationBindings"]>["prepareFork"]>;

function topicUrl(chatId: string, topicId: number): string | undefined {
  const internalId = telegramForumLinkId(chatId);
  return internalId ? "https://t.me/c/" + internalId + "/" + topicId : undefined;
}

export const prepareTelegramConversationFork: PrepareFork = async (params) => {
  const topic = parseTelegramTopicConversation(params.source);
  const thread = params.source.threadId?.trim();
  const explicit = thread ? parseTelegramTarget(thread) : undefined;
  if (
    !topic ||
    !topic.thread.id ||
    (params.source.parentConversationId && params.source.parentConversationId !== topic.chatId) ||
    (thread &&
      thread !== String(topic.thread.id) &&
      (explicit?.chatId !== topic.chatId || explicit.messageThreadId !== topic.thread.id)) ||
    (params.isGroup
      ? topic.thread.scope !== "forum" || !telegramForumLinkId(topic.chatId)
      : topic.thread.scope !== "dm" ||
        params.senderId !== topic.chatId ||
        params.channelContext?.chat?.topicId !== topic.thread.id)
  ) {
    return {
      ok: false,
      reason: "Use /fork in a Telegram forum topic or your own private bot topic.",
    };
  }
  const title = params.title ?? "Forked conversation";
  if (Array.from(title).length > 128) {
    return { ok: false, reason: "Telegram topic titles must be at most 128 characters." };
  }
  const readConfig = createRuntimeConfigReader(params.cfg);
  const cfg = readConfig();
  const accountForFork = (current: typeof cfg) => {
    const account = mergeTelegramAccountConfig(current, params.accountId);
    // Creation has a separate effective gate, including inherited permissions.
    // All other account changes still invalidate binding and recap delivery.
    return { ...account, actions: { ...account.actions, createForumTopic: undefined } };
  };
  const accountConfig = accountForFork(cfg);
  const blocked = telegramTopicCreationBlock({ cfg, accountId: params.accountId });
  if (blocked) {
    return { ok: false, reason: blocked };
  }
  // A config reload can change the Bot API between ingress and preparation.
  // Private topic IDs and even the numeric bot ID can overlap on two APIs.
  const expectedApiEndpointId = telegramApiEndpointId(accountConfig.apiRoot);
  const receivedOn = params.channelContext?.chat?.botApiEndpointId;
  if (
    (receivedOn ??
      (params.isGroup ? telegramApiEndpointId(accountForFork(params.cfg).apiRoot) : undefined)) !==
    expectedApiEndpointId
  ) {
    return {
      ok: false,
      reason: "Check the Telegram Bot API endpoint and send /fork again in its topic.",
    };
  }
  const receivedBy = params.channelContext?.chat?.botUserId;
  const expectedBotUserId =
    !params.isGroup && typeof receivedBy === "number" ? receivedBy : undefined;
  const matchesBot = (current: typeof cfg) =>
    params.isGroup ||
    (expectedBotUserId !== undefined &&
      expectedBotUserId === resolveTelegramAccountBotId(current, params.accountId, "inspect"));
  if (!matchesBot(cfg)) {
    return {
      ok: false,
      reason: "Check the active Telegram bot and start /fork again in its topic.",
    };
  }
  // Recovery can use a new config after restart, including a different Bot
  // API serving the same numeric bot, chat and topic IDs.
  const owner = {
    expectedApiEndpointId,
    ...(expectedBotUserId === undefined ? {} : { expectedBotUserId }),
  };
  let topicCreated = false;
  const assertCurrent = () => {
    params.assertCurrent();
    params.signal?.throwIfAborted();
    const current = readConfig();
    if (
      current.channels?.telegram?.enabled === false ||
      !listTelegramAccountIds(current).includes(params.accountId) ||
      !isDeepStrictEqual(accountForFork(current), accountConfig) ||
      accountConfig.enabled === false ||
      !matchesBot(current)
    ) {
      throw new Error("Telegram account or policy changed; send a new /fork request.");
    }
    if (!topicCreated) {
      const reason = telegramTopicCreationBlock({ cfg: current, accountId: params.accountId });
      if (reason) {
        throw new PlatformMessageNotDispatchedError(reason, { cause: undefined, retryable: false });
      }
    }
  };
  assertCurrent();
  const bindings = getSessionBindingService();
  const capabilities = bindings.getCapabilities({
    channel: "telegram",
    accountId: params.accountId,
  });
  if (!capabilities.bindSupported || !capabilities.placements.includes("current")) {
    return {
      ok: false,
      reason:
        "Telegram thread bindings are unavailable. Ask the bot administrator to check threadBindings.enabled for this account before using /fork.",
    };
  }
  assertCurrent();
  return {
    ok: true,
    assertCurrent,
    formatRecap: (text) => {
      const fence = markdownCodeFence(text);
      return {
        text: [fence, text, fence].join("\n"),
        channelData: { telegram: { linkPreview: false, ...owner } },
      };
    },
    bindRecapDelivery: (payload) => {
      const data = payload.channelData?.telegram;
      const telegram = isRecord(data) ? data : {};
      // These actions use independent dispatch paths and cannot carry a recap.
      if (payload.location || telegram.reaction !== undefined) {
        throw new Error(
          "Keep the Telegram fork recap as a message. Check reply hooks for reactions or locations.",
        );
      }
      return {
        ...payload.channelData,
        telegram: { ...telegram, linkPreview: false, expectedApiEndpointId, expectedBotUserId },
      };
    },
    create: async (targetSessionKey) => {
      const { createForumTopicTelegram } = await loadTelegramSendModule();
      params.signal?.throwIfAborted();
      assertCurrent();
      if (topicCreated) {
        throw new Error("The fork topic already exists. Continue in that topic.");
      }
      const created = await createForumTopicTelegram(topic.chatId, title, {
        cfg,
        accountId: params.accountId,
        ...owner,
        assertPlatformSendAuthorized: assertCurrent,
      });
      // Once Telegram has accepted the write, a later creation denial must
      // not strand the copied session without its binding.
      topicCreated = true;
      if (created.chatId !== topic.chatId) {
        throw new Error(
          "Telegram returned a different chat. Check the created topic before trying /fork again.",
        );
      }
      const conversationId = buildTelegramConversationId({
        chatId: created.chatId,
        thread: { scope: topic.thread.scope, id: created.topicId },
      });
      const url = topicUrl(created.chatId, created.topicId);
      try {
        params.signal?.throwIfAborted();
        assertCurrent();
        const binding = await bindings.bind({
          targetSessionKey,
          targetKind: "session",
          placement: "current",
          conversation: {
            channel: "telegram",
            accountId: params.accountId,
            conversationId,
            parentConversationId: created.chatId,
          },
          metadata: { threadName: title, boundBy: params.senderId },
          assertCurrent: () => {
            assertCurrent();
            // A reload can replace the binding manager after topic creation.
            const manager = getTelegramThreadBindingManager(params.accountId);
            if (manager?.topicEndpoint !== expectedApiEndpointId) {
              throw new Error(
                "Telegram Bot API endpoint changed. Check the created topic before rebinding.",
              );
            }
            if (
              expectedBotUserId !== undefined &&
              manager.currentBotUserId() !== expectedBotUserId
            ) {
              throw new Error(
                "Telegram bot changed. Start the binding from its private topic again.",
              );
            }
          },
        });
        return { binding, url };
      } catch (error) {
        throw new Error(
          "Telegram topic " +
            (url ?? conversationId) +
            " was created, but its session binding was not confirmed: " +
            formatErrorMessage(error),
          { cause: error },
        );
      }
    },
  };
};
