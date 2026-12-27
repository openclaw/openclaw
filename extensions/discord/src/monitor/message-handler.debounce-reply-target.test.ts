import { installDiscordIngressTestRuntime } from "../test-support/ingress-runtime.js";

installDiscordIngressTestRuntime();
import { expect, it, onTestFinished, vi } from "vitest";
import {
  createDiscordMessageHandler,
  preflightDiscordMessageMock,
  processDiscordMessageMock,
} from "./message-handler.module-test-helpers.js";
import {
  createDiscordMessage,
  createGuildEvent,
  createGuildTextClient,
} from "./message-handler.preflight.test-helpers.js";
import {
  createDiscordHandlerParams,
  createDiscordQueuePreflightContext,
} from "./message-handler.test-helpers.js";

function createTextMessageData(messageId: string, channelId = "ch-1") {
  return {
    channel_id: channelId,
    author: { id: "user-1" },
    message: {
      id: messageId,
      author: { id: "user-1", bot: false },
      content: "hello",
      channel_id: channelId,
      attachments: [],
    },
  };
}

it("keeps replies to a different message out of an ordinary debounced batch", async () => {
  const params = createDiscordHandlerParams();
  params.cfg.messages = { inbound: { debounceMs: 20 } };
  preflightDiscordMessageMock.mockImplementation(
    async (preflightParams: { data: ReturnType<typeof createTextMessageData> }) => ({
      ...createDiscordQueuePreflightContext(preflightParams.data.channel_id),
      message: preflightParams.data.message,
      messageText: preflightParams.data.message.content,
    }),
  );
  const handler = createDiscordMessageHandler(params);
  const ordinary = createTextMessageData("m-ordinary");
  const reply = createTextMessageData("m-other-bot-reply");
  Object.assign(reply.message, {
    messageReference: {
      type: 0,
      message_id: "m-other-bot",
      channel_id: reply.channel_id,
    },
    referencedMessage: {
      id: "m-other-bot",
      author: { id: "other-bot", bot: true },
    },
  });

  await handler(ordinary as never, {} as never);
  await handler(reply as never, {} as never);

  await expect.poll(() => preflightDiscordMessageMock.mock.calls.length).toBe(2);
  expect(preflightDiscordMessageMock.mock.calls.map(([call]) => call)).toMatchObject([
    { data: { message: { content: "hello" } } },
    { data: { message: { content: "hello" } } },
  ]);
  expect(processDiscordMessageMock).toHaveBeenCalledTimes(2);
});

it("gives a bot mention and a standalone status their own preflight anchors", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const botId = "123456789012345678";
  const channelId = "builds";
  const client = createGuildTextClient(channelId);
  const params = createDiscordHandlerParams({ botUserId: botId });
  params.cfg.messages = { inbound: { debounceMs: 20 } };
  const handler = createDiscordMessageHandler({
    ...params,
    discordConfig: { allowBots: "mentions" },
  });
  onTestFinished(() => handler.deactivate());
  preflightDiscordMessageMock.mockResolvedValue(null);
  for (const id of ["mention", "status"]) {
    const message = createDiscordMessage({
      id,
      channelId,
      content: id === "mention" ? `<@${botId}> Hello` : "Build finished.",
      mentionedUsers: id === "mention" ? [{ id: botId }] : [],
      author: { id: "build-bot", bot: true },
    });
    const event = createGuildEvent({
      channelId,
      guildId: "guild",
      author: message.author,
      message,
    });
    await handler(event, client);
  }
  await vi.advanceTimersByTimeAsync(20);
  expect(preflightDiscordMessageMock.mock.calls.map(([call]) => call)).toMatchObject([
    { data: { message: { id: "mention" } }, batch: [{ message: { id: "mention" } }] },
    { data: { message: { id: "status" } }, batch: [{ message: { id: "status" } }] },
  ]);
});
