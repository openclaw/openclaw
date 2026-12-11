import type { Message } from "grammy/types";
import {
  consumeChannelAdmissionEvidence,
  readChannelContextAdmissionEvidence,
  withRegisteredChannelIngress,
} from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { resolveCommandAuthorizationAsync } from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { getChildLogger } from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTelegramHandlerAuthorization } from "./bot-handlers.inbound-authorization.js";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import { buildTelegramMessageContextForTest } from "./bot-message-context.test-harness.js";
import { resolveTelegramMessageThreadSpec } from "./bot/helpers.js";
import { telegramPlugin } from "./channel.js";
import { setTelegramRuntime } from "./runtime.js";
import { clearTelegramRuntimeForTest } from "./runtime.test-support.js";

vi.mock("openclaw/plugin-sdk/conversation-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/conversation-runtime")>()),
  readChannelAllowFromStore: async () => [],
}));

// mock-isolation: keep the plugin-state topic-name cache out of the identity handoff fixture.
vi.mock("./forum-topic-metadata.js", () => ({
  resolveTelegramForumTopicMetadata: async () => ({}),
}));

const forumChatId = -1001234567890;
// Listed without a sender list: the group gate admits every member.
const listedChatId = -1009876543210;
const topicId = 99;
const ownerId = "42";
const forumConfig = { allowFrom: [ownerId], groupPolicy: "allowlist" as const };
const listedConfig = { requireMention: false };
const telegram = {
  dmPolicy: "allowlist" as const,
  allowFrom: [ownerId],
  // No group sender list: the listed group's members are admitted by the group gate alone.
  groupAllowFrom: [],
  groupPolicy: "allowlist" as const,
  groups: { [String(forumChatId)]: forumConfig, [String(listedChatId)]: listedConfig },
  accounts: { default: { botToken: "default-token" }, ops: { botToken: "ops-token" } },
};
const cfg: OpenClawConfig = {
  agents: { defaults: { model: "anthropic/claude-opus-4-5", workspace: "/tmp/openclaw" } },
  commands: { ownerAllowFrom: [`telegram:${ownerId}`] },
  channels: { telegram },
  messages: { groupChat: { mentionPatterns: [] } },
};
const resolveTelegramGroupConfig = (chatId: string | number) => ({
  groupConfig:
    chatId === forumChatId ? forumConfig : chatId === listedChatId ? listedConfig : undefined,
  topicConfig: undefined,
});
beforeEach(() => setRuntimeConfigSnapshot(cfg));
afterEach(clearRuntimeConfigSnapshot);
afterEach(clearTelegramRuntimeForTest);

const forumChat = { id: forumChatId, type: "supergroup", title: "Forum", is_forum: true } as const;
const listedChat = {
  id: listedChatId,
  type: "supergroup",
  title: "Team",
  is_forum: false,
} as const;
const privateChat = { id: Number(ownerId), type: "private", first_name: "Pat" } as const;

// The authorization gate and the context builder each describe the conversation.
// The host binds the sender's identity only when both descriptions agree, so every
// row runs both real producers instead of a hand-written context.
it.each([
  { name: "forum topic", accountId: "default", chat: forumChat, topic: topicId, messageIds: [7] },
  {
    // A member, not the owner: owners pass the command gate, members only the group gate.
    name: "listed group without a sender list",
    accountId: "default",
    chat: listedChat,
    senderId: "77",
    messageIds: [7],
  },
  {
    name: "private topic",
    accountId: "default",
    chat: privateChat,
    topic: topicId,
    messageIds: [7],
  },
  { name: "unthreaded DM", accountId: "default", chat: privateChat, messageIds: [7] },
  {
    name: "private topic, second account",
    accountId: "ops",
    chat: privateChat,
    topic: topicId,
    messageIds: [7],
  },
  {
    name: "private topic, buffered pair",
    accountId: "default",
    chat: privateChat,
    topic: topicId,
    messageIds: [7, 8],
  },
])("binds the sender's identity for a $name message", (row) =>
  withRegisteredChannelIngress(
    { plugin: telegramPlugin, config: cfg, setRuntime: setTelegramRuntime },
    async (runtime) => {
      const { accountId, chat, topic, messageIds } = row;
      const senderId = ("senderId" in row && row.senderId) || ownerId;
      const isGroup = chat.type === "supergroup";
      const authorization = createTelegramHandlerAuthorization({
        accountId,
        ownerAgentId: "main",
        bot: {} as RegisterTelegramHandlerParams["bot"],
        cfg,
        mediaMaxBytes: 1,
        opts: { token: "test-token", buildContext: runtime.channel.inbound.buildContext },
        runtime: { error: vi.fn(), exit: vi.fn(), log: vi.fn() },
        telegramCfg: telegram,
        logger: getChildLogger({ module: "telegram/admission-test" }),
        resolveGroupPolicy: (chatId) => ({
          allowlistEnabled: true,
          allowed: true,
          ...(chatId === listedChatId ? { groupConfig: listedConfig } : {}),
        }),
        resolveGroupActivation: () => undefined,
        resolveGroupRequireMention: () => false,
        resolveTelegramGroupConfig,
        shouldSkipUpdate: () => false,
        processMessage: async () => ({ kind: "completed" }),
      });
      const messages = messageIds.map(
        (messageId): Message =>
          ({
            message_id: messageId,
            date: 1_700_000_000,
            chat,
            from: { id: Number(senderId), is_bot: false, first_name: "Pat" },
            message_thread_id: topic,
            is_topic_message: topic === undefined ? undefined : true,
            text: "hello",
          }) as Message,
      );
      const channelIngressResolvers = [];
      for (const msg of messages) {
        const gate = await authorization.authorizeInboundMessage({
          msg,
          chatId: chat.id,
          isGroup,
          isForum: "is_forum" in chat && chat.is_forum,
          senderId,
          requireConfiguredGroup: false,
          dmAccess: "silent",
        });
        if (!gate.allowed) {
          throw new Error("expected message admission");
        }
        channelIngressResolvers.push(gate.resolveChannelIngress);
      }

      const built = await buildTelegramMessageContextForTest({
        message: messages.at(-1) as unknown as Record<string, unknown>,
        cfg,
        accountId,
        buildContext: runtime.channel.inbound.buildContext,
        options: { channelIngressResolvers },
        resolveTelegramGroupConfig,
      });
      if (!built) {
        throw new Error("expected a message context");
      }
      const context = built.ctxPayload;

      expect(context.MessageThreadId).toBe(topic);
      expect(
        consumeChannelAdmissionEvidence(readChannelContextAdmissionEvidence(context)),
      ).toMatchObject({
        ingressState: "present",
        invoker: { state: "present", kind: "person" },
      });
      const owner = await resolveCommandAuthorizationAsync({
        cfg,
        ctx: context,
        commandAuthorized: false,
      });
      expect(owner.senderIsOwner).toBe(senderId === ownerId);
    },
  ),
);

// A button press reaches the message pipeline as a synthetic message from the presser; the
// router's sender check returns the ingress the host binds to that turn.
it.each([
  { name: "forum topic", chat: forumChat, topic: topicId, senderId: ownerId },
  { name: "listed group without a sender list", chat: listedChat, senderId: "77" },
  { name: "private topic", chat: privateChat, topic: topicId, senderId: ownerId },
  { name: "unthreaded DM", chat: privateChat, senderId: ownerId },
])("binds the sender of a button press in a $name to the turn it starts", (row) =>
  withRegisteredChannelIngress(
    { plugin: telegramPlugin, config: cfg, setRuntime: setTelegramRuntime },
    async (runtime) => {
      const { chat, topic, senderId } = row;
      const isGroup = chat.type === "supergroup";
      const authorization = createTelegramHandlerAuthorization({
        accountId: "default",
        ownerAgentId: "main",
        bot: {} as RegisterTelegramHandlerParams["bot"],
        cfg,
        mediaMaxBytes: 1,
        opts: { token: "test-token", buildContext: runtime.channel.inbound.buildContext },
        runtime: { error: vi.fn(), exit: vi.fn(), log: vi.fn() },
        telegramCfg: telegram,
        logger: getChildLogger({ module: "telegram/admission-test" }),
        resolveGroupPolicy: (chatId) => ({
          allowlistEnabled: true,
          allowed: true,
          ...(chatId === listedChatId ? { groupConfig: listedConfig } : {}),
        }),
        resolveGroupActivation: () => undefined,
        resolveGroupRequireMention: () => false,
        resolveTelegramGroupConfig,
        shouldSkipUpdate: () => false,
        processMessage: async () => ({ kind: "completed" }),
      });
      const pressed = {
        message_id: 7,
        date: 1_700_000_000,
        chat,
        from: { id: Number(senderId), is_bot: false, first_name: "Pat" },
        message_thread_id: topic,
        is_topic_message: topic === undefined ? undefined : true,
        text: "callback_data: pick",
      } as Message;
      const context = await authorization.resolveTelegramEventAuthorizationContext({
        cfg,
        chatId: chat.id,
        isGroup,
        senderId,
        threadSpec: resolveTelegramMessageThreadSpec(pressed, chat.id === forumChatId),
      });
      const senderIngress = await authorization.authorizeTelegramEventSender({
        chatId: chat.id,
        isGroup,
        senderId,
        mode: isGroup ? "callback-scope" : "callback-allowlist",
        context,
      });
      if (!senderIngress) {
        throw new Error("expected the press to be admitted");
      }

      const built = await buildTelegramMessageContextForTest({
        message: pressed as unknown as Record<string, unknown>,
        cfg,
        accountId: "default",
        buildContext: runtime.channel.inbound.buildContext,
        options: {
          threadSpec: context.threadSpec,
          forceWasMentioned: true,
          messageIdOverride: "cbq-1",
          channelIngressResolvers: [senderIngress],
        },
        resolveTelegramGroupConfig,
      });
      if (!built) {
        throw new Error("expected a message context");
      }
      expect(
        consumeChannelAdmissionEvidence(readChannelContextAdmissionEvidence(built.ctxPayload)),
      ).toMatchObject({
        ingressState: "present",
        invoker: { state: "present", kind: "person" },
      });
    },
  ),
);
