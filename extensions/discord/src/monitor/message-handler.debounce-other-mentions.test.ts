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

it.each(["other only", "configured bot name", "same reply to the bot"])(
  "handles an adjacent native other-user mention: %s",
  async (address) => {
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
    const author = { id: "user-1", bot: false, username: "Alice" };
    const target = createDiscordMessage({
      id: "bot-post",
      channelId,
      content: "Earlier bot reply",
      author: { id: "openclaw-bot", bot: true },
    });
    const reply =
      address === "same reply to the bot"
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
      content: "Reply with ACK.",
      author,
    });
    const followupText =
      address === "configured bot name" ? "Hey Claw, include <@123>" : "<@123> this is for Riley";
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
          messages: { inbound: { debounceMs: 20 }, groupChat: { mentionPatterns: ["hey claw"] } },
        },
        discordConfig: { mentionPatterns: { mode: "allow" } },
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
      address === "other only"
        ? [["request", "Reply with ACK."]]
        : [["aside", `Reply with ACK.\n${followupText.replace("<@123>", "@Riley")}`]],
    );
  },
);
