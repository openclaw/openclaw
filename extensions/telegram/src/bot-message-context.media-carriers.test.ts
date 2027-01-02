import { expect, it, vi } from "vitest";
import { toTelegramInboundMediaRef } from "./bot-handlers.inbound-media.js";
import { buildTelegramMessageContextForTest } from "./bot-message-context.test-harness.js";

// mock-isolation: keep model-catalog loading out of deterministic media-carrier fixtures.
vi.mock("./sticker-vision.runtime.js", () => ({
  resolveStickerVisionSupportRuntime: vi.fn(async () => false),
}));

const directChat = { id: 42, type: "private", first_name: "Ada" } as const;
const groupChat = { id: -1001, type: "supergroup", title: "Ops" };
const sender = { id: 1, is_bot: false, first_name: "Ada" };
const file = { file_id: "media-1", file_unique_id: "media-u1" };
const sticker = { ...file, type: "regular", width: 1, height: 1 };
type BuildParams = Parameters<typeof buildTelegramMessageContextForTest>[0];
async function build(params: BuildParams) {
  return (await buildTelegramMessageContextForTest(params))?.ctxPayload;
}
const reply = (chat: { id: number; type: string }, media: Record<string, unknown>) => ({
  message_id: 10,
  date: 1_699_999_999,
  chat,
  from: { id: 7, is_bot: true, first_name: "Bot" },
  ...media,
});

it("preserves direct conversation facts for policy admission after a topic-bound message", async () => {
  const ctx = await build({
    message: {
      chat: directChat,
      from: { id: 42, is_bot: false, first_name: "Ada", username: "ada" },
      message_thread_id: 7,
      is_topic_message: true,
    },
    resolveTelegramGroupConfig: () => ({
      groupConfig: {
        tools: { deny: ["write"] },
        toolsBySender: { "channel:telegram:42": { deny: ["exec"] } },
      },
      topicConfig: { agentId: "support" },
    }),
  });
  expect(ctx).toMatchObject({
    ChatId: "42",
    ChatType: "direct",
    SenderId: "42",
    MessageThreadId: 7,
  });
  expect(ctx?.ConversationToolPolicy).toBeUndefined();
});

it("keeps immediate native sticker kind ahead of MIME and deeper reply media", async () => {
  const ctx = await build({
    message: { chat: directChat, text: "What was that?" },
    replyChain: [
      {
        messageId: "10",
        sender: "Pat",
        mediaKind: "sticker",
        mediaType: "image/webp",
        replyToId: "9",
      },
      { messageId: "9", sender: "Sam", mediaType: "document" },
    ],
  });
  expect(ctx?.ReplyToBody).toBe("<media:sticker>");
  expect(ctx?.Body).toContain("[Reply chain - nearest first]");
  expect(ctx?.Body).toContain("<media:sticker>");
  expect(ctx?.Body).toContain("<media:document>");
});

it("keeps the native reply kind when a cached chain is filtered out", async () => {
  const ctx = await build({
    message: {
      chat: groupChat,
      from: sender,
      text: "What was that?",
      reply_to_message: reply(groupChat, {
        from: sender,
        photo: [{ ...file, width: 1, height: 1 }],
      }),
    },
    cfg: { channels: { telegram: { groupPolicy: "allowlist", contextVisibility: "allowlist" } } },
    resolveTelegramGroupConfig: () => ({
      groupConfig: { requireMention: false, allowFrom: ["1"], tools: { deny: ["exec"] } },
      topicConfig: undefined,
    }),
    replyChain: [{ messageId: "10", sender: "Hidden", senderId: "999", mediaType: "image" }],
  });
  expect(ctx?.ConversationToolPolicy).toBeUndefined();
  expect(ctx?.ReplyToBody).toBe("<media:image>");
  expect(ctx?.media?.map((fact) => fact.kind)).toEqual(["image"]);
});

it.each([
  { fileName: "chart.jpg", kind: "image", contentType: "image/jpeg" },
  { fileName: "report.pdf", kind: "document", contentType: "application/pdf" },
] as const)(
  "preserves hydrated $contentType reply media and Telegram's selected quote",
  async ({ fileName, kind, contentType }) => {
    const mediaPath = `/tmp/openclaw/media/inbound/${fileName}`;
    const ctx = await build({
      message: {
        chat: directChat,
        text: "What does it show?",
        reply_to_message: reply(directChat, {
          caption: "Weekly chart",
          document: { ...file, file_name: fileName, mime_type: contentType },
        }),
        quote: { text: "Weekly", position: 0 },
      },
      replyChain: [
        {
          messageId: "10",
          sender: "self",
          senderId: "7",
          body: "Weekly chart",
          mediaPath,
          mediaKind: kind,
          mediaType: contentType,
        },
      ],
    });
    expect(ctx).toMatchObject({
      media: [{ path: mediaPath, kind, contentType }],
      ReplyToBody: "Weekly",
    });
    expect(ctx?.ReplyChain?.[0]).toMatchObject({ sender: "self", body: "Weekly", isQuote: true });
  },
);

it("attaches duration only to the download of the same voice note", () => {
  const msg = { chat: directChat, message_id: 1, date: 1, voice: { ...file, duration: 9 } };
  const download = {
    id: "note",
    kind: "audio" as const,
    size: 4,
    path: "/tmp/note.ogg",
    savedAt: 1,
  };
  expect(
    toTelegramInboundMediaRef(msg, { ...download, fileUniqueId: file.file_unique_id }).durationMs,
  ).toBe(9000);
  expect(toTelegramInboundMediaRef(msg, { ...download, fileUniqueId: "other" })).not.toHaveProperty(
    "durationMs",
  );
});

it("keeps each downloaded voice duration when the batch starts with text", async () => {
  const ctx = await build({
    message: { chat: directChat, text: "Two notes" },
    allMedia: [
      { kind: "audio", durationMs: 9000 },
      { kind: "audio", durationMs: 4000 },
    ],
  });
  expect(ctx?.media?.map((media) => media.durationMs)).toEqual([9000, 4000]);
});

it("keeps mixed aggregate media out of command text and preserves voice modality", async () => {
  const ctx = await build({
    message: {
      chat: groupChat,
      text: undefined,
      voice: { ...file, duration: 1 },
    },
    allMedia: [{ kind: "audio", fileUniqueId: "other" }, { kind: "image" }, { kind: "document" }],
    historyLimit: 5,
  });
  expect(ctx).toMatchObject({
    RawBody: "",
    BodyForAgent: "",
    CommandBody: "",
    SourceModality: "voice",
  });
  expect(ctx?.CommandSource).toBeUndefined();
  expect(ctx?.media?.[0]).not.toHaveProperty("durationMs");
  expect(ctx?.media?.map((fact) => fact.kind)).toEqual(["audio", "image", "document"]);
});

it.each([
  [false, true, "😭", false, "😭"],
  [true, false, undefined, false, "<media:sticker>"],
  [false, false, undefined, true, "[Sticker] A waving sticker"],
] as const)(
  "keeps stickers meaningful without visual understanding (animated %s, video %s, emoji %s, cached %s)",
  async (animated, video, emoji, cached, expected) => {
    const ctx = await build({
      message: {
        chat: { ...groupChat, id: cached ? -1002 : groupChat.id },
        text: undefined,
        ...(!cached && {
          reply_to_message: reply(groupChat, { text: "No Sunday-only tickets yet." }),
        }),
        sticker: { ...sticker, is_animated: animated, is_video: video, emoji },
      },
      allMedia: cached
        ? [
            {
              kind: "sticker",
              path: "/tmp/sticker.webp",
              contentType: "image/webp",
              stickerMetadata: {
                fileId: file.file_id,
                fileUniqueId: file.file_unique_id,
                cachedDescription: "A waving sticker",
              },
            },
          ]
        : [{ kind: "sticker" }],
      resolveTelegramGroupConfig: () => ({
        groupConfig: { requireMention: !cached },
        topicConfig: undefined,
      }),
      historyLimit: cached ? 5 : 0,
    });
    expect(ctx?.BodyForAgent).toBe(expected);
    if (cached) {
      expect(ctx).toMatchObject({
        media: [{ path: "/tmp/sticker.webp", contentType: "image/webp" }],
        StickerMediaIncluded: true,
        SkipStickerMediaUnderstanding: true,
      });
    } else {
      expect(ctx).toMatchObject({ ReplyToBody: "No Sunday-only tickets yet.", WasMentioned: true });
    }
  },
);

it("marks only the recording of the message directly replied to", async () => {
  const voice = (messageId: string, replyToId?: string) => ({
    messageId,
    sender: "Pat",
    mediaKind: "audio" as const,
    mediaType: "audio/ogg",
    mediaPath: `/tmp/voice-${messageId}.ogg`,
    ...(replyToId ? { replyToId } : {}),
  });
  const targets = async (replyChain: BuildParams["replyChain"]) =>
    (
      await build({
        message: {
          chat: directChat,
          text: "How does this sound?",
          reply_to_message: reply(directChat, { text: "listen" }),
        },
        replyChain,
      })
    )?.media?.map((fact) => [fact.path, fact.replyTarget]);
  expect(await targets([voice("10", "9"), voice("9")])).toEqual([
    ["/tmp/voice-10.ogg", true],
    ["/tmp/voice-9.ogg", false],
  ]);
  expect(await targets([voice("9")])).toEqual([["/tmp/voice-9.ogg", false]]);
});

it("keeps a buffered member's direct voice reply distinct from older chain audio", async () => {
  const first = {
    chat: { ...directChat, type: "private" as const },
    from: sender,
    date: 1700000000,
    message_id: 11,
    text: "hello",
  };
  const ctx = await build({
    message: { ...first, text: "hello\nlisten" },
    options: {
      bufferedMessages: [
        first,
        {
          ...first,
          message_id: 12,
          text: "listen",
          reply_to_message: {
            ...first,
            message_id: 10,
            reply_to_message: undefined,
            voice: { ...file, duration: 2 },
          },
        },
      ],
    },
    resolveBufferedReplyMedia: async () => ({
      kind: "audio",
      path: "/tmp/direct.ogg",
      contentType: "audio/ogg",
    }),
    replyChain: [
      {
        messageId: "9",
        sender: "Pat",
        mediaKind: "audio",
        mediaType: "audio/ogg",
        mediaPath: "/tmp/older.ogg",
      },
    ],
  });
  expect(ctx?.media?.map((fact) => [fact.path, fact.replyTarget])).toEqual([
    ["/tmp/direct.ogg", true],
    ["/tmp/older.ogg", false],
  ]);
});

it("keeps a visible external voice reply without an ID distinct from unattributed history", async () => {
  const voice = { kind: "audio" as const, path: "/tmp/direct.ogg", contentType: "audio/ogg" };
  const ctx = await build({
    message: {
      chat: directChat,
      text: "listen",
      external_reply: {
        origin: { type: "user", sender_user: sender, date: 1700000000 },
        voice: { ...file, duration: 2 },
      },
    },
    replyMedia: [voice],
  });
  expect(ctx?.media).toMatchObject([{ path: "/tmp/direct.ogg", replyTarget: true }]);
  const history = await build({
    message: { chat: directChat, text: "listen" },
    replyChain: [
      { sender: "Pat", mediaKind: "audio", mediaType: "audio/ogg", mediaPath: "/tmp/older.ogg" },
    ],
  });
  expect(history?.media).toMatchObject([{ path: "/tmp/older.ogg", replyTarget: false }]);
});
