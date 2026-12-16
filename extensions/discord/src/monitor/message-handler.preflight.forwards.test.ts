import { MessageReferenceType } from "discord-api-types/v10";
import { saveRemoteMedia } from "openclaw/plugin-sdk/media-runtime";
import { expect, it, vi } from "vitest";
import { ChannelType, Message } from "../internal/discord.js";
import {
  createFakeRestClient,
  createInternalTestClient,
} from "../internal/test-builders.test-support.js";
import { installDiscordIngressTestRuntime } from "../test-support/ingress-runtime.js";
import { preflightDiscordMessage } from "./message-handler.preflight.js";
import {
  createDiscordMessage,
  createDiscordPreflightArgs,
  DEFAULT_PREFLIGHT_CFG,
} from "./message-handler.preflight.test-helpers.js";

vi.mock("openclaw/plugin-sdk/media-runtime", { spy: true });
installDiscordIngressTestRuntime();

it("keeps each forward with its own caption and media in a debounced DM", async () => {
  const channelId = "dm-batched-forwards";
  const client = createInternalTestClient();
  client.rest = createFakeRestClient([{ id: channelId, type: ChannelType.DM }]);
  const author = { id: "300000000000000003", bot: false, username: "Alice" };
  vi.mocked(saveRemoteMedia).mockImplementation(async ({ url, fallbackContentType }) => ({
    id: "saved-media",
    path: new URL(url).pathname,
    contentType: fallbackContentType,
    size: 5,
  }));
  function forward(id: string, caption: string, quote: string, filename: string, mime: string) {
    const url = `https://cdn.discordapp.com/attachments/1/${filename}`;
    const attachment = { id, filename, content_type: mime, size: 5, url, proxy_url: url };
    const raw = createDiscordMessage({
      id,
      channelId,
      content: caption,
      author,
      messageReference: {
        type: MessageReferenceType.Forward,
        message_id: `source-${id}`,
        channel_id: "source-channel",
      },
    }).rawData;
    return new Message(client, {
      ...raw,
      message_snapshots: [
        {
          message: {
            content: quote,
            attachments: [attachment],
            type: raw.type,
            timestamp: raw.timestamp,
            edited_timestamp: null,
            embeds: [],
            mentions: [],
            mention_roles: [],
          },
        },
      ],
    });
  }
  const first = forward("first", "First note", "/stop", "diagram.png", "image/png");
  const last = forward("last", "Second note", "Second quote", "clip.mp4", "video/mp4");
  const result = await preflightDiscordMessage({
    ...createDiscordPreflightArgs({
      cfg: {
        ...DEFAULT_PREFLIGHT_CFG,
        channels: { discord: { dmPolicy: "allowlist", allowFrom: [author.id] } },
      },
      discordConfig: { dmPolicy: "allowlist", allowFrom: [author.id] },
      client,
      data: { channel_id: channelId, author: last.author, message: last },
    }),
    allowFrom: [author.id],
    batch: [{ message: first }, { message: last }],
  });
  expect(result).toMatchObject({
    baseText: "First note\nSecond note",
    messageText:
      "First note\n[Forwarded message]\n/stop\n<media:image>\nSecond note\n[Forwarded message]\nSecond quote\n<media:video>",
    preparedMedia: [
      {
        messageId: "first",
        fileName: "diagram.png",
        contentType: "image/png",
        path: "/attachments/1/diagram.png",
      },
      {
        messageId: "last",
        fileName: "clip.mp4",
        contentType: "video/mp4",
        path: "/attachments/1/clip.mp4",
      },
    ],
  });
});
