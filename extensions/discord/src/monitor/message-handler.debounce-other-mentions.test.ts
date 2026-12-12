import { MessageType } from "discord-api-types/v10";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { installDiscordIngressTestRuntime } from "../test-support/ingress-runtime.js";
import { createDiscordMessageDispatcher } from "./message-dispatcher.js";
import {
  createDiscordMessage,
  createDiscordPreflightArgs,
  createGuildEvent,
  createGuildTextClient,
} from "./message-handler.preflight.test-helpers.js";
import { processDiscordMessage } from "./message-handler.process.js";
import { createIngressLifecycle } from "./message-handler.test-helpers.js";

vi.mock("./message-handler.process.js", { spy: true });
installDiscordIngressTestRuntime();

it.each([
  "other only",
  "configured bot name",
  "same reply to the bot",
  "anchored bot name",
  "bot reply with an aside",
])("handles an adjacent native other-user mention: %s", async (address) => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const channelId = "channel-mixed-address";
  const guildId = "guild-mixed-address";
  const client = createGuildTextClient(channelId);
  client.fetchGuild = async () => {
    throw new Error("Guild icon unavailable");
  };
  const botAside = address === "bot reply with an aside";
  const named = address === "configured bot name" || address === "anchored bot name";
  const botId = "123456789012345678";
  const author = { id: "user-1", bot: botAside, username: "Alice" };
  const target = createDiscordMessage({
    id: "bot-post",
    channelId,
    content: "Earlier bot reply",
    author: { id: botId, bot: true },
  });
  const reply =
    address === "same reply to the bot" || botAside
      ? {
          type: MessageType.Reply,
          referencedMessage: target,
          messageReference: { message_id: target.id, channel_id: channelId },
        }
      : {};
  const request = createDiscordMessage({
    ...reply,
    id: "request",
    channelId,
    content: botAside ? `<@${botId}> Reply with ACK.` : "Reply with ACK.",
    mentionedUsers: botAside ? [{ id: botId, username: "OpenClaw" }] : [],
    author,
  });
  const followupText = named ? "Hey Claw, include <@123>" : "<@123> this is for Riley";
  const aside = createDiscordMessage({
    ...reply,
    id: "aside",
    channelId,
    content: followupText,
    author,
    mentionedUsers: [{ id: "123", username: "Riley" }],
  });
  const event = (message: typeof request) =>
    createGuildEvent({ channelId, guildId, author: message.author, message });
  const processed = vi.mocked(processDiscordMessage).mockResolvedValue(undefined);
  onTestFinished(() => processed.mockRestore());
  const settled = createDeferred<void>();
  const dispatcher = createDiscordMessageDispatcher({
    ...createDiscordPreflightArgs({
      cfg: {
        messages: {
          inbound: { debounceMs: 20 },
          groupChat: {
            mentionPatterns: [address === "anchored bot name" ? "^hey claw" : "hey claw"],
          },
        },
      },
      discordConfig: {
        mentionPatterns: { mode: "allow" },
        allowBots: botAside ? "mentions" : true,
      },
      botUserId: botId,
      data: event(request),
      client,
    }),
    guildEntries: {
      [guildId]: {
        channels: { [channelId]: { requireMention: false, ignoreOtherMentions: true } },
      },
    },
    runtime: {
      log: vi.fn(),
      error: (error) => settled.reject(new Error(String(error))),
      exit: vi.fn(),
    },
  });
  onTestFinished(() => dispatcher.deactivate());
  await dispatcher(event(request), client);
  await dispatcher(event(aside), client, {
    turnAdoptionLifecycle: {
      ...createIngressLifecycle(),
      onAdopted: async () => settled.resolve(),
    },
  });
  await vi.advanceTimersByTimeAsync(20);
  await settled.promise;
  expect(processed.mock.calls.map(([ctx]) => [ctx.message.id, ctx.messageText])).toEqual(
    botAside
      ? [["request", "@OpenClaw Reply with ACK."]]
      : address === "other only"
        ? [["request", "Reply with ACK."]]
        : [["aside", `Reply with ACK.\n${followupText.replace("<@123>", "@Riley")}`]],
  );
});
