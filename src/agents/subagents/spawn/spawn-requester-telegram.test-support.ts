import type { ChannelOutboundSessionRoute } from "../../../channels/plugins/types.core.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../../test-utils/channel-plugins.js";

function parseTarget(target: string) {
  const match = /^telegram:(-?\d+)(?::topic:(\d+))?$/.exec(target);
  const chatId = match?.[1];
  return chatId ? { chatId, topic: match[2] } : undefined;
}

export function createTelegramTopicTestRegistry() {
  return createTestRegistry([
    {
      pluginId: "telegram",
      source: "test",
      plugin: {
        ...createChannelTestPluginBase({ id: "telegram", label: "Telegram" }),
        messaging: {
          inferTargetChatType: ({ to }: { to: string }) => {
            const chatId = parseTarget(to)?.chatId;
            return chatId ? (chatId.startsWith("-") ? "group" : "direct") : undefined;
          },
          resolveOutboundSessionRoute: ({
            target,
            threadId,
          }: {
            target: string;
            threadId?: string | number | null;
          }): ChannelOutboundSessionRoute | null => {
            const parsed = parseTarget(target);
            if (!parsed) {
              return null;
            }
            const hint = /^\d+$/.test(String(threadId ?? "")) ? Number(threadId) : undefined;
            const topic = hint ?? (parsed.topic ? Number(parsed.topic) : undefined);
            const chatType = parsed.chatId.startsWith("-") ? "group" : "direct";
            const sessionKey = `agent:main:telegram:${chatType}:${parsed.chatId}`;
            return {
              sessionKey,
              baseSessionKey: sessionKey,
              peer: { kind: chatType, id: parsed.chatId },
              chatType,
              from: target,
              to: target,
              ...(topic !== undefined ? { threadId: topic } : {}),
            };
          },
        },
      },
    },
  ]);
}

export const telegramTopicSpawnCases = [
  {
    name: "a private-chat topic hint",
    to: "telegram:123456789",
    threadId: "42",
    accountId: "default",
  },
  {
    name: "a private-chat topic in the destination",
    to: "telegram:123456789:topic:42",
    threadId: undefined,
    accountId: "default",
  },
  {
    name: "a private chat with an unusable topic hint",
    to: "telegram:123456789",
    threadId: "not-a-topic",
    accountId: "jira",
  },
  { name: "a group forum topic", to: "telegram:-1001234567890", threadId: "42", accountId: "jira" },
] as const;
