import fs from "node:fs/promises";
import path from "node:path";
import {
  createMessageReceiptFromOutboundResults,
  sendDurableMessageBatch,
  type MessageReceiptPart,
} from "openclaw/plugin-sdk/channel-outbound";
import { createOutboundTestPlugin } from "openclaw/plugin-sdk/channel-test-helpers";
import {
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import * as mediaRuntime from "openclaw/plugin-sdk/media-runtime";
import {
  addTestHook,
  createEmptyPluginRegistry,
  createTestRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import * as webMedia from "openclaw/plugin-sdk/web-media";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deliverReplies } from "./bot/delivery.js";
import { sendTelegramPayloadMessages, telegramOutbound } from "./outbound-adapter.js";
import { createTelegramPromptContextProjectionSequence } from "./prompt-context-projection.js";
import type { TelegramSendResult } from "./send-message-types.js";
import { editMessageTelegram, sendLocationTelegram, sendMessageTelegram } from "./send.js";
import {
  resolveTelegramTestUpload,
  useTelegramHttpFixture,
} from "./send.telegram-http.test-support.js";

const voiceForbidden = "Bad Request: VOICE_MESSAGES_FORBIDDEN";
const documentInvalid = "Bad Request: DOCUMENT_INVALID";

function createOggPage(flags: number, sequence: number, granule: number, packet: Buffer): Buffer {
  const header = Buffer.alloc(28);
  header.write("OggS", 0, "latin1");
  header[5] = flags;
  header.writeBigUInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(1, 14);
  header.writeUInt32LE(sequence, 18);
  header[26] = 1;
  header[27] = packet.length;
  return Buffer.concat([header, packet]);
}

function createOggOpus(seconds: number): Buffer {
  const preSkip = 312;
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "latin1");
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(48_000, 12);
  const tags = Buffer.concat([Buffer.from("OpusTags"), Buffer.alloc(8)]);
  return Buffer.concat([
    createOggPage(2, 0, 0, head),
    createOggPage(0, 1, 0, tags),
    createOggPage(4, 2, preSkip + Math.round(seconds * 48_000), Buffer.from([0xf8, 0xff, 0xfe])),
  ]);
}

function createMp3(seconds: number): Buffer {
  const frame = Buffer.alloc(384);
  frame.writeUInt32BE(0xfffb94c4);
  return Buffer.concat(Array.from({ length: Math.round((seconds * 48_000) / 1152) }, () => frame));
}

function createMp4Atom(name: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(header.length + payload.length, 0);
  header.write(name, 4, "latin1");
  return Buffer.concat([header, payload]);
}

function createM4a(seconds: number): Buffer {
  const movieHeader = Buffer.alloc(100);
  movieHeader.writeUInt32BE(1_000, 12);
  movieHeader.writeUInt32BE(Math.round(seconds * 1_000), 16);
  return Buffer.concat([
    createMp4Atom("ftyp", Buffer.from("M4A \0\0\0\0M4A isom", "latin1")),
    createMp4Atom("moov", createMp4Atom("mvhd", movieHeader)),
  ]);
}

describe("Telegram send recovery conformance over HTTP", () => {
  const emptyMessage = "Bad Request: text must be non-empty";
  const writeForbidden = "Bad Request: CHAT_WRITE_FORBIDDEN";
  const effectId = "5104841245755180586";
  const fixture = useTelegramHttpFixture();
  const { cfg, requests, rejections, runtime, buttons } = fixture;
  const sendThrough = (
    entry: Parameters<typeof fixture.sendThrough>[0],
    text: string,
    mediaUrl?: string,
    rich = false,
    options?: Parameters<typeof fixture.sendThrough>[6],
  ) => fixture.sendThrough(entry, text, async () => {}, mediaUrl, rich, undefined, options);
  let bot: typeof fixture.bot;
  let photoPath: string;
  let photos: string[];
  let voicePath: string;
  const requestOptions = () => ({ cfg, api: bot.api });
  const mediaOptions = () => ({ ...requestOptions(), mediaLocalRoots: [fixture.mediaDir] });
  const photoOptions = () => ({ ...mediaOptions(), mediaUrl: photoPath });
  const fieldValues = (key: string, start = 0) =>
    requests.slice(start).map(({ fields }) => fields[key]);
  const expectMethods = (...methods: string[]) =>
    expect(requests.map(({ method }) => method)).toEqual(methods);
  const expectFields = (fields: Record<string, unknown[]>, start = 0) => {
    for (const [key, values] of Object.entries(fields)) {
      expect(fieldValues(key, start), key).toEqual(values);
    }
  };
  const mockAudio = (
    contentType: string,
    fileName = "clip",
    buffer: Buffer = Buffer.from("audio-bytes"),
  ) =>
    vi.spyOn(webMedia, "loadWebMedia").mockResolvedValue({
      buffer,
      kind: "audio",
      contentType,
      fileName,
    });
  const configWith = <const T extends object>(overrides: T) => ({
    channels: { telegram: { ...cfg.channels.telegram, ...overrides } },
  });
  const expectPartial = (sending: Promise<unknown>, messageIds: string[], receipt?: unknown) =>
    expect(sending).rejects.toMatchObject({
      deliveryResult: { messageIds, ...(receipt ? { receipt } : {}) },
    });
  const hooks = (
    ...entries: Array<Pick<Parameters<typeof addTestHook>[0], "hookName" | "handler"> | false>
  ) => {
    const registry = createEmptyPluginRegistry();
    for (const entry of entries) {
      if (entry) {
        addTestHook({ registry, pluginId: "recovery", ...entry });
      }
    }
    initializeGlobalHookRunner(registry);
  };
  beforeAll(async () => {
    voicePath = path.join(fixture.mediaDir, "note.ogg");
    await fs.writeFile(
      voicePath,
      Buffer.concat([
        Buffer.from("OggS"),
        Buffer.alloc(24),
        Buffer.from("OpusHead"),
        Buffer.alloc(32),
      ]),
    );
    photos = await Promise.all(
      Array.from({ length: 11 }, async (_, index) => {
        const file = path.join(fixture.mediaDir, `album-${index}.png`);
        await fs.copyFile(fixture.photoPath, file);
        return file;
      }),
    );
  });
  afterEach(() => {
    resetGlobalHookRunner();
    vi.restoreAllMocks();
  });
  const deliverThroughCore = async (payload: ReplyPayload) => {
    const plugin = createOutboundTestPlugin({ id: "telegram", outbound: telegramOutbound });
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]));
    try {
      const result = await sendDurableMessageBatch({
        cfg,
        channel: "telegram",
        to: "123",
        skipQueue: true,
        mediaAccess: { localRoots: [fixture.mediaDir] },
        deps: { telegram: sendMessageTelegram },
        payloads: [payload],
      });
      expect(result).toMatchObject({ status: "sent" });
    } finally {
      resetPluginRuntimeStateForTest();
    }
  };
  const deliver = (
    replies: Parameters<typeof deliverReplies>[0]["replies"],
    options: Partial<Parameters<typeof deliverReplies>[0]> = {},
  ) =>
    deliverReplies({
      cfg,
      bot,
      runtime,
      chatId: "123",
      token: cfg.channels.telegram.botToken,
      mediaLocalRoots: [fixture.mediaDir],
      replyToMode: "off",
      textLimit: 4000,
      replies,
      ...options,
    });
  beforeEach(() => {
    ({ bot, photoPath } = fixture);
  });

  it.each([
    { length: 4000, mode: "batched", topic: undefined, replies: [431] },
    { length: 4000, mode: "batched", topic: 47, replies: [431] },
    { length: 4001, mode: "batched", topic: undefined, replies: [undefined, undefined] },
    { length: 4001, mode: "batched", topic: 47, replies: [undefined, undefined] },
    { length: 4001, mode: "all", topic: 47, replies: [431, 431] },
  ] as const)(
    "reports native replies for $length characters in $mode mode with topic $topic",
    async ({ length, mode, topic, replies }) => {
      const reported: TelegramSendResult[] = [];
      const result = await sendMessageTelegram("-100123", "x".repeat(length), {
        api: bot.api,
        cfg: configWith({ richMessages: false }),
        messageThreadId: topic,
        replyToMessageId: 431,
        replyToIdSource: "implicit",
        replyToMode: mode,
        textLimit: 4000,
        onDeliveryResult: (delivery) => {
          reported.push(structuredClone(delivery));
        },
      });
      expectMethods(...replies.map(() => "sendMessage"));
      expectFields({
        message_thread_id: replies.map(() => topic),
        text: length === 4000 ? ["x".repeat(4000)] : ["x".repeat(4000), "x"],
        reply_to_message_id: [...replies],
        reply_parameters: replies.map(() => undefined),
      });
      const receipt = createMessageReceiptFromOutboundResults({
        results: [result],
        replyToId: "431",
      });
      expect(receipt.replyToId).toBe("431");
      const placement = (parts: MessageReceiptPart[]) =>
        parts.map((part) => [
          part.platformMessageId,
          part.threadId,
          part.replyToId,
          part.nativeReplyAbsent,
        ]);
      const expected = replies.map((reply, index) => [
        String(index + 1),
        topic?.toString(),
        reply?.toString(),
        reply === undefined ? true : undefined,
      ]);
      expect(placement(reported.flatMap((delivery) => delivery.receipt?.parts ?? []))).toEqual(
        expected,
      );
      expect(placement(receipt.parts)).toEqual(expected);
      expect(receipt.parts.map((part) => part.index)).toEqual(replies.map((_, index) => index));
    },
  );

  it.each([
    { topic: undefined, reply: undefined },
    { topic: undefined, reply: 431 },
    { topic: 47, reply: undefined },
    { topic: 47, reply: 431 },
  ] as const)(
    "reports one accepted file with topic $topic and reply $reply",
    async ({ topic, reply }) => {
      const reported: TelegramSendResult[] = [];
      const result = await sendMessageTelegram("-100123", "Caption", {
        ...photoOptions(),
        messageThreadId: topic,
        replyToMessageId: reply,
        onDeliveryResult: (delivery) => {
          reported.push(structuredClone(delivery));
        },
      });
      expectMethods("sendPhoto");
      const placement = {
        ...(topic ? { threadId: String(topic) } : {}),
        ...(reply ? { replyToId: String(reply) } : {}),
      };
      expect(reported).toHaveLength(1);
      for (const { receipt } of [...reported, result]) {
        const { threadId, replyToId, parts } = receipt!;
        expect({ threadId, replyToId }).toEqual({
          threadId: undefined,
          replyToId: undefined,
          ...placement,
        });
        expect(parts.map(({ raw: _raw, ...part }) => part)).toEqual([
          {
            platformMessageId: "1",
            kind: "media",
            index: 0,
            ...placement,
            ...(reply ? {} : { nativeReplyAbsent: true }),
          },
        ]);
      }
    },
  );

  it("keeps the accepted prefix when a later text page lands in the wrong topic", async () => {
    fixture.responseFor = () =>
      requests.length === 2
        ? {
            message_id: 2,
            message_thread_id: 48,
            chat: { id: -100123, type: "supergroup" },
          }
        : undefined;
    const reported: TelegramSendResult[] = [];
    const sending = sendMessageTelegram("-100123", "x".repeat(8001), {
      api: bot.api,
      cfg: configWith({ richMessages: false }),
      messageThreadId: 47,
      replyToMessageId: 431,
      replyToIdSource: "implicit",
      replyToMode: "batched",
      textLimit: 4000,
      onDeliveryResult: (delivery) => {
        reported.push(structuredClone(delivery));
      },
    });
    const parts = [
      { platformMessageId: "1", threadId: "47", nativeReplyAbsent: true },
      { platformMessageId: "2", threadId: "48", nativeReplyAbsent: true },
    ];
    await expectPartial(sending, ["1", "2"], { parts });
    expect(reported.flatMap(({ receipt }) => receipt?.parts ?? [])).toMatchObject(parts);
    expectMethods("sendMessage", "sendMessage");
    expectFields({
      reply_to_message_id: [undefined, undefined],
      reply_parameters: [undefined, undefined],
    });
  });

  it.each(["direct", "public"] as const)(
    "keeps %s first-reply ownership and final controls on multipart rich fallback",
    async (entry) => {
      rejections.push("Bad Request: RICH_MESSAGE_CONTENT_REQUIRED");
      const pendingEffect = entry === "public" ? effectId : undefined;
      const result = await sendThrough(entry, "A".repeat(4500), undefined, true, {
        firstReply: true,
        textLimit: 32_768,
        linkPreview: false,
        messageEffectId: pendingEffect,
      });
      expectMethods("sendRichMessage", "sendMessage", "sendMessage");
      expect(requests[0]!.fields.rich_message).toMatchObject({ skip_entity_detection: true });
      expect(fieldValues("message_effect_id")).toEqual([pendingEffect, pendingEffect, undefined]);
      expectFields(
        {
          parse_mode: [undefined, undefined],
          text: ["A".repeat(4000), "A".repeat(500)],
          reply_parameters:
            entry === "direct"
              ? [{ message_id: 7, quote: "quote", allow_sending_without_reply: true }, undefined]
              : [undefined, undefined],
          reply_markup: [undefined, { inline_keyboard: buttons }],
          link_preview_options: [{ is_disabled: true }, { is_disabled: true }],
        },
        1,
      );
      expect(result.receipt?.platformMessageIds).toEqual(["2", "3"]);
    },
  );

  it.each([
    {
      rejection: "can't parse entities",
      text: `**${"x".repeat(1024)}**`,
      captions: [`<b>${"x".repeat(1024)}</b>`, "x".repeat(1024)],
    },
    { rejection: "text must be non-empty", text: "\u200b", captions: ["\u200b", undefined] },
  ])(
    "recovers a rejected caption ($rejection) without duplicating accepted media",
    async ({ rejection, text, captions }) => {
      rejections.push(`Bad Request: ${rejection}`);
      const result = await sendThrough("direct", text, photoPath, false, { textMode: "markdown" });
      expectMethods("sendPhoto", "sendPhoto");
      expect(fieldValues("caption")).toEqual(captions);
      expect(requests[1]!.fields.parse_mode).toBeUndefined();
      expect(result).toMatchObject({ receipt: { platformMessageIds: ["2"] } });
    },
  );

  it.each([
    { kind: "rich", rejection: "CHAT_WRITE_FORBIDDEN", method: "sendRichMessage" },
    { kind: "photo", rejection: "message thread not found", method: "sendPhoto" },
  ])(
    "does not retry a $kind send after $rejection",
    async ({ kind, rejection, method: expectedMethod }) => {
      rejections.push(`Bad Request: ${rejection}`);
      await expect(
        sendThrough(
          "direct",
          "answer",
          kind === "photo" ? photoPath : undefined,
          kind === "rich",
          kind === "rich" ? {} : { threadId: 77 },
        ),
      ).rejects.toThrow(rejection);
      expectMethods(expectedMethod);
      if (kind === "photo") {
        expect(requests[0]!.fields.message_thread_id).toBe("77");
      }
    },
  );

  it.each([
    ["image/png", "sendPhoto", "photo", "image.png"],
    ["video/quicktime", "sendVideo", "video", "video.mov"],
    ["audio/mpeg", "sendAudio", "audio", "audio.mp3"],
    ["image/gif", "sendAnimation", "animation", "animation.gif"],
    ["application/x-custom", "sendDocument", "document", "file.bin"],
  ])(
    "serializes anonymous %s media with its MIME-derived filename",
    async (contentType, method, field, filename) => {
      vi.spyOn(webMedia, "loadWebMedia").mockResolvedValue({
        buffer: Buffer.from("external-loader-bytes"),
        contentType,
        kind: undefined,
      });
      await deliver([{ mediaUrl: "https://example.com/anonymous" }], {
        mediaLocalRoots: undefined,
      });
      expectMethods(method);
      const upload = resolveTelegramTestUpload(requests[0]!.fields, field);
      expect(upload.name).toBe(filename);
      expect(await upload.text()).toBe("external-loader-bytes");
    },
  );

  it.each(["direct", "public"] as const)(
    "batches %s photos with one caption and reply, preserving the trailing singleton",
    async (entry) => {
      const result =
        entry === "direct"
          ? await deliver([{ text: "Album", mediaUrls: photos, replyToId: "7" }], {
              replyToMode: "first",
              thread: { scope: "forum", id: 77 },
              silent: true,
            })
          : await sendMessageTelegram("123", "Album", {
              ...mediaOptions(),
              mediaUrls: photos,
              replyToMessageId: 7,
              replyToIdSource: "implicit",
              replyToMode: "first",
              messageThreadId: 77,
              silent: true,
            });
      expectMethods("sendMediaGroup", "sendPhoto");
      const album = JSON.parse(String(requests[0]!.fields.media));
      expect(album.map((item: { caption?: string }) => item.caption)).toEqual([
        "Album",
        ...Array(9).fill(undefined),
      ]);
      expect(fieldValues("message_thread_id").map(String)).toEqual(["77", "77"]);
      expect(fieldValues("disable_notification").map(String)).toEqual(["true", "true"]);
      expect(String(requests[0]!.fields.reply_to_message_id)).toBe("7");
      expect(requests[1]!.fields.reply_to_message_id).toBeUndefined();
      expect(requests[1]!.fields.reply_parameters).toBeUndefined();
      expect(result.receipt?.platformMessageIds).toEqual([
        ...Array.from({ length: 10 }, (_, index) => String(1001 + index)),
        "2",
      ]);
    },
  );

  it.each(["observer", "abort", "revoked"] as const)(
    "keeps an accepted album receipt when the next batch is stopped by %s",
    async (failure) => {
      const abort = new AbortController();
      let authorized = true;
      const ids = Array.from({ length: 10 }, (_, index) => String(1001 + index));
      await expectPartial(
        sendMessageTelegram("123", "Album", {
          ...mediaOptions(),
          mediaUrls: photos,
          messageThreadId: 77,
          signal: abort.signal,
          assertPlatformSendAuthorized: () => {
            if (!authorized) {
              throw new Error("authority revoked");
            }
          },
          onDeliveryResult: ({ messageId }) => {
            if (failure === "observer") {
              throw new Error("observer failed");
            }
            if (messageId === ids.at(-1)) {
              if (failure === "abort") {
                abort.abort();
              } else if (failure === "revoked") {
                authorized = false;
              }
            }
          },
        }),
        ids,
        { platformMessageIds: ids, threadId: "77" },
      );
      expectMethods("sendMediaGroup");
    },
  );

  it("records every accepted album part before a streaming observer can fail", async () => {
    const sequence = createTelegramPromptContextProjectionSequence({
      record: async () => {
        throw new Error("projection unavailable");
      },
    });
    const accepted = vi.fn();
    await expectPartial(
      deliver([{ mediaUrls: photos.slice(0, 2) }], {
        promptContextSequence: sequence,
        onMediaAccepted: accepted,
      }),
      ["1001", "1002"],
    );
    expect(accepted).toHaveBeenCalledExactlyOnceWith(photos.slice(0, 2));
    expectMethods("sendMediaGroup");
  });

  it.each([
    { name: "the first photo", rejected: ["1.png"], tries: 2, arrived: "23" },
    { name: "the middle photo", rejected: ["2.png"], tries: 2, arrived: "13" },
    { name: "the last photo", rejected: ["3.png"], tries: 2, arrived: "12" },
    { name: "the first photo once", rejected: ["1.png"], tries: 1, arrived: "231" },
    { name: "every photo", rejected: ["1.png", "2.png", "3.png"], tries: 2, arrived: "" },
  ])(
    "keeps the other photos and the text of a split album when Telegram rejects $name",
    async ({ rejected, tries, arrived: expected }) => {
      const album = ["1.png", "2.png", "3.png"].map((name) => path.join(fixture.mediaDir, name));
      await Promise.all(album.map((file) => fs.copyFile(fixture.photoPath, file)));
      const attempts: string[] = [];
      const arrived: string[] = [];
      fixture.handleRequest = (method, fields, response) => {
        const name =
          method === "sendPhoto" ? resolveTelegramTestUpload(fields, "photo").name : undefined;
        if (name) {
          attempts.push(name);
        }
        const failed =
          name &&
          rejected.includes(name) &&
          attempts.filter((item) => item === name).length <= tries;
        if (method !== "sendMediaGroup" && !failed) {
          arrived.push(name ? name[0]! : String(fields.text));
          return false;
        }
        response.statusCode = 400;
        response.end(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: failed
              ? "Bad Request: FILE_INVALID"
              : "Bad Request: PHOTO_INVALID_DIMENSIONS",
          }),
        );
        return true;
      };
      const text = "x".repeat(1100);
      await deliver([{ text, mediaUrls: album }]);
      const texts = arrived.filter((item) => item.length > 1);
      expect(arrived.filter((item) => item.length === 1).join("")).toBe(expected);
      expect(texts.filter((item) => item.includes(text))).toHaveLength(1);
      expect(texts.filter((item) => item.includes("Delivery failed"))).toHaveLength(
        tries === 2 ? 1 : 0,
      );
      for (const name of rejected) {
        expect(attempts.filter((item) => item === name)).toHaveLength(2);
        expect(texts.at(-1)!.includes(name)).toBe(tries === 2);
      }
    },
  );

  const splitAlbum = (entry: "reply" | "message tool") => {
    const text = "x".repeat(1100);
    const mediaUrls = photos.slice(0, 3);
    return entry === "reply"
      ? deliver([{ text, mediaUrls }])
      : sendMessageTelegram("123", text, { ...mediaOptions(), mediaUrls });
  };
  const uploadedPhotos = () =>
    requests
      .filter(({ method }) => method === "sendPhoto")
      .map(({ fields }) => resolveTelegramTestUpload(fields, "photo").name);

  it("sends every photo and the text of a split message tool album once", async () => {
    rejections.push("Bad Request: PHOTO_INVALID_DIMENSIONS");
    const result = await splitAlbum("message tool");
    expectMethods("sendMediaGroup", "sendPhoto", "sendPhoto", "sendPhoto", "sendMessage");
    expect(uploadedPhotos()).toEqual(["album-0.png", "album-1.png", "album-2.png"]);
    expect(requests.at(-1)!.fields.text).toBe("x".repeat(1100));
    expect(result.receipt?.platformMessageIds).toEqual(["2", "3", "4", "5"]);
  });

  it.each([
    { rejected: [0], tries: 2, arrived: [1, 2] },
    { rejected: [1], tries: 2, arrived: [0, 2] },
    { rejected: [2], tries: 2, arrived: [0, 1] },
    { rejected: [0], tries: 1, arrived: [1, 2, 0] },
    { rejected: [0, 1, 2], tries: 2, arrived: [] },
  ])(
    "tells the message tool which photos of a split album arrived ($rejected rejected $tries times)",
    async ({ rejected, tries, arrived }) => {
      const label = (index: number) => `album-${index}.png`;
      const attempts: string[] = [];
      const accepted: string[] = [];
      fixture.handleRequest = (method, fields, response) => {
        const name =
          method === "sendPhoto" ? resolveTelegramTestUpload(fields, "photo").name : undefined;
        if (name) {
          attempts.push(name);
        }
        const failed =
          name !== undefined &&
          rejected.map(label).includes(name) &&
          attempts.filter((item) => item === name).length <= tries;
        if (method !== "sendMediaGroup" && !failed) {
          accepted.push(name ?? String(fields.text));
          return false;
        }
        response.statusCode = 400;
        response.end(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: failed
              ? "Bad Request: FILE_INVALID"
              : "Bad Request: PHOTO_INVALID_DIMENSIONS",
          }),
        );
        return true;
      };
      const outcome = await splitAlbum("message tool").then(
        () => "sent",
        (error: unknown) => formatErrorMessage(error),
      );
      expect(accepted.filter((item) => item.endsWith(".png"))).toEqual(arrived.map(label));
      expect(accepted.filter((item) => item === "x".repeat(1100))).toHaveLength(
        arrived.length > 0 ? 1 : 0,
      );
      expect(accepted).toHaveLength(arrived.length + (arrived.length > 0 ? 1 : 0));
      if (tries === 1) {
        expect(outcome).toBe("sent");
      } else {
        expect(outcome).toContain("FILE_INVALID");
        expect(outcome).toContain(
          `Delivered: ${arrived.map(label).join(", ") || "nothing"}. Not delivered: ${rejected.map(label).join(", ")} (rejected by Telegram).${arrived.length > 0 ? " Don't send the delivered files again." : ""}`,
        );
      }
      for (const index of rejected) {
        expect(attempts.filter((item) => item === label(index))).toHaveLength(2);
      }
    },
  );

  it("tells the message tool that only the text of a refused voice note arrived", async () => {
    fixture.handleRequest = (method, _fields, response) => {
      if (method !== "sendVoice" && method !== "sendDocument") {
        return false;
      }
      response.statusCode = 400;
      response.end(
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: `Bad Request: ${method === "sendVoice" ? "VOICE_MESSAGES_FORBIDDEN" : "DOCUMENT_INVALID"}`,
        }),
      );
      return true;
    };
    const report = path.join(fixture.mediaDir, "report.txt");
    await fs.writeFile(report, "report");
    const outcome = await sendMessageTelegram("123", "Spoken text", {
      ...mediaOptions(),
      mediaUrls: [voicePath, report],
      asVoice: true,
    }).then(
      () => "sent",
      (error: unknown) => formatErrorMessage(error),
    );
    expect(outcome).toContain(
      "Delivered: note.ogg (only its text). Not delivered: report.txt (rejected by Telegram).",
    );
    expectMethods("sendVoice", "sendDocument", "sendMessage", "sendDocument", "sendDocument");
  });

  it.each(["reply", "message tool"] as const)(
    "stops a split %s album without resending when the connection drops",
    async (entry) => {
      rejections.push("Bad Request: PHOTO_INVALID_DIMENSIONS", "", { resetConnection: true });
      await expectPartial(splitAlbum(entry), ["2"]);
      expectMethods("sendMediaGroup", "sendPhoto", "sendPhoto");
      expect(uploadedPhotos()).toEqual(["album-0.png", "album-1.png"]);
    },
  );

  it.each(["photo-rejected", "unrelated-rejection"] as const)(
    "keeps album recovery and caption ordering under %s",
    async (outcome) => {
      rejections.push(
        ...(outcome === "photo-rejected"
          ? ["Bad Request: PHOTO_INVALID_DIMENSIONS"]
          : Array<string>(4).fill(writeForbidden)),
      );
      if (outcome === "photo-rejected") {
        rejections.push("Bad Request: PHOTO_INVALID_DIMENSIONS");
      }
      const sending = deliver([{ text: "x".repeat(1100), mediaUrls: photos.slice(0, 2) }]);
      if (outcome === "unrelated-rejection") {
        await expect(sending).rejects.toThrow("CHAT_WRITE_FORBIDDEN");
        expectMethods("sendMediaGroup", "sendPhoto", "sendPhoto", "sendMessage");
      } else {
        const result = await sending;
        expectMethods("sendMediaGroup", "sendPhoto", "sendDocument", "sendPhoto", "sendMessage");
        expect(requests.at(-1)!.fields.text).toBe("x".repeat(1100));
        expect(result.receipt?.platformMessageIds).toEqual(["3", "4", "5"]);
      }
    },
  );

  it.each(["text", "album"] as const)(
    "stops %s continuation on a wrong-topic acceptance without losing the receipt",
    async (kind) => {
      const accepted = (message_id: number, message_thread_id: number) => ({
        message_id,
        message_thread_id,
        date: 1700000000,
        chat: { id: 123, type: "supergroup" },
      });
      fixture.responseFor = (method) =>
        method.startsWith("send")
          ? kind === "album"
            ? [accepted(51, 77), accepted(52, 88)]
            : accepted(51, 88)
          : undefined;
      await expectPartial(
        deliver(
          [
            {
              text: "A".repeat(8000),
              ...(kind === "album" ? { mediaUrls: photos.slice(0, 2) } : {}),
            },
          ],
          { thread: { scope: "forum", id: 77 }, richMessages: false, textLimit: 32768 },
        ),
        kind === "album" ? ["51", "52"] : ["51"],
        kind === "album" ? { parts: [{ threadId: "77" }, { threadId: "88" }] } : { threadId: "88" },
      );
      expect(requests).toHaveLength(1);
    },
  );

  it("classifies migration rejection as not dispatched without rewriting the destination", async () => {
    rejections.push({
      error_code: 400,
      description: "Bad Request: group chat was upgraded to a supergroup chat",
      parameters: { migrate_to_chat_id: -100123 },
    });
    const error = await sendThrough("public", "answer").catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(PlatformMessageNotDispatchedError);
    expect(error).toMatchObject({ retryable: false, message: expect.stringContaining("-100123") });
    expect(fieldValues("chat_id")).toEqual(["123"]);
  });

  it.each(["accepted", "forbidden", "unrelated", "missing-fallback", "caption-too-long"] as const)(
    "settles a voice reply with %s provider outcome and mirrors only accepted content",
    async (outcome) => {
      const overlong = outcome === "caption-too-long";
      const missingFallback = outcome === "missing-fallback";
      const failure = outcome === "unrelated" ? "CHAT_WRITE_FORBIDDEN" : undefined;
      hooks({
        hookName: "message_sending",
        handler: (event: { content: string }) =>
          event.content === "spoken fallback" ? { content: "Allowed fallback" } : undefined,
      });
      if (overlong) {
        rejections.push("Bad Request: caption is too long", "", emptyMessage, emptyMessage);
      } else if (outcome !== "accepted") {
        rejections.push(
          ...(outcome === "unrelated"
            ? Array<string>(3).fill(writeForbidden)
            : missingFallback
              ? [voiceForbidden, documentInvalid, voiceForbidden, documentInvalid]
              : [voiceForbidden]),
        );
      }
      const mirror = vi.fn();
      const recordingAt: number[] = [];
      const sending = deliver(
        [
          {
            mediaUrl: voicePath,
            audioAsVoice: true,
            ...(overlong
              ? { text: "\u200b".repeat(1024) }
              : outcome === "missing-fallback"
                ? {}
                : { spokenText: "spoken fallback" }),
          },
        ],
        {
          transcriptMirror: mirror,
          onVoiceRecording: () => {
            recordingAt.push(requests.length);
          },
        },
      );
      if (failure) {
        await expect(sending).rejects.toThrow(failure);
        expect(mirror).not.toHaveBeenCalled();
      } else {
        await expect(sending).resolves.toMatchObject({
          delivered: true,
          ...(overlong ? { receipt: { platformMessageIds: ["2"] } } : {}),
        });
        expect(mirror).toHaveBeenCalledExactlyOnceWith({
          text: missingFallback
            ? expect.stringContaining("Delivery failed")
            : overlong
              ? undefined
              : "Allowed fallback",
          mediaUrls: outcome === "forbidden" || missingFallback ? undefined : [voicePath],
        });
      }
      expect(recordingAt).toEqual(failure ? [0, 1] : missingFallback ? [0, 2] : [0]);
      expectMethods(
        ...(overlong
          ? ["sendVoice", "sendVoice", "sendMessage", "sendMessage"]
          : outcome === "forbidden"
            ? ["sendVoice", "sendMessage"]
            : outcome === "accepted"
              ? ["sendVoice"]
              : missingFallback
                ? ["sendVoice", "sendDocument", "sendVoice", "sendDocument", "sendMessage"]
                : ["sendVoice", "sendVoice", "sendMessage"]),
      );
      expect(requests[overlong ? 1 : 0]!.fields.caption).toBeUndefined();
      if (outcome === "forbidden") {
        expect(requests[1]!.fields.text).toBe("Allowed fallback");
      }
    },
  );

  it.each([false, true])(
    "keeps accepted text when a delivery pin fails (required: %s)",
    async (required) => {
      rejections.push("", "Bad Request: not enough rights");
      const sending = deliver([{ text: "answer", delivery: { pin: { enabled: true, required } } }]);
      if (required) {
        await expect(sending).rejects.toMatchObject({
          deliveryResult: { messageIds: ["1"], visibleReplySent: true },
        });
      } else {
        await expect(sending).resolves.toMatchObject({ delivered: true });
      }
      expectMethods("sendMessage", "pinChatMessage");
      expect(requests[1]!.fields.message_id).toBe(1);
    },
  );

  it.each(["literal", "rewrite", "blank", "rejected"] as const)(
    "reports %s content through real hooks and the prompt projection",
    async (outcome) => {
      const observed = vi.fn();
      const sent = vi.fn();
      hooks(
        { hookName: "message_sent", handler: sent },
        (outcome === "rewrite" || outcome === "blank") && {
          hookName: "message_sending",
          handler: () => ({ content: outcome === "rewrite" ? "Allowed" : "  " }),
        },
      );
      const sequence = createTelegramPromptContextProjectionSequence({
        source: { transcriptMessageId: "assistant-1" },
        record: async (record) => {
          observed(record);
          return true;
        },
      });
      if (outcome === "rejected") {
        rejections.push(writeForbidden);
      }
      const sending = deliver([{ text: "<code>&lt;b&gt;x&lt;/b&gt;</code>" }], {
        textMode: "html",
        promptContextSequence: sequence,
      });
      if (outcome === "rejected") {
        await expect(sending).rejects.toThrow("CHAT_WRITE_FORBIDDEN");
        await sequence.fail();
      } else {
        await sending;
        await sequence.finish();
      }
      expect(sent).toHaveBeenCalledWith(
        expect.objectContaining({ success: outcome === "literal" || outcome === "rewrite" }),
        expect.anything(),
      );
      if (outcome === "blank" || outcome === "rejected") {
        expect(observed).not.toHaveBeenCalled();
      } else {
        expect(observed).toHaveBeenCalledExactlyOnceWith(
          outcome === "rewrite"
            ? { messageId: 1, text: "Allowed" }
            : {
                messageId: 1,
                text: "<b>x</b>",
                projection: { transcriptMessageId: "assistant-1", partIndex: 0, finalPart: true },
              },
        );
      }
      expect(fieldValues("text")).toEqual(
        outcome === "blank"
          ? []
          : [outcome === "rewrite" ? "Allowed" : "<code>&lt;b&gt;x&lt;/b&gt;</code>"],
      );
    },
  );
  it("keeps accepted media and voice fallback text receipts when later media is rejected", async () => {
    rejections.push("", "VOICE_MESSAGES_FORBIDDEN", "", ...Array<string>(3).fill(writeForbidden));
    const mirror = vi.fn();
    const sending = deliver(
      [
        {
          mediaUrls: [photos[0]!, voicePath, photos[1]!],
          audioAsVoice: true,
          spokenText: "Voice fallback",
        },
      ],
      { transcriptMirror: mirror },
    );
    await expectPartial(sending, ["1", "3"]);
    expect(mirror).not.toHaveBeenCalled();
    expectMethods("sendPhoto", "sendVoice", "sendMessage", "sendPhoto", "sendPhoto", "sendMessage");
  });

  it.each([false, true])(
    "retains accepted media when its empty follow-up needs a keyboard retrofit (rejected: %s)",
    async (rejected) => {
      rejections.push(
        "",
        emptyMessage,
        emptyMessage,
        ...(rejected ? ["Bad Request: keyboard retrofit failed"] : []),
      );
      const sending = sendMessageTelegram("123", "\u200b".repeat(1025), {
        ...photoOptions(),
        textMode: "html",
        buttons,
      });
      if (rejected) {
        await expectPartial(sending, ["1"]);
      } else {
        await expect(sending).resolves.toMatchObject({
          messageId: "1",
          meta: { telegramHasInlineKeyboard: true },
        });
      }
      expectMethods("sendPhoto", "sendMessage", "sendMessage", "editMessageReplyMarkup");
      expect(requests.at(-1)!.fields).toMatchObject({
        message_id: 1,
        reply_markup: { inline_keyboard: buttons },
      });
    },
  );

  it.each([false, true])(
    "preserves mixed upload order with forced documents=%s",
    async (forceDocument) => {
      const document = path.join(fixture.mediaDir, "report.pdf");
      await fs.writeFile(document, "%PDF-1.4\nreport");
      await sendMessageTelegram("123", "Attachments", {
        ...mediaOptions(),
        mediaUrls: [photos[0]!, photos[1]!, document, photos[2]!, photos[3]!],
        forceDocument,
      });
      expectMethods(
        ...(forceDocument
          ? Array(5).fill("sendDocument")
          : ["sendMediaGroup", "sendDocument", "sendMediaGroup"]),
      );
      const names = requests.flatMap(({ fields }) =>
        typeof fields.media === "string"
          ? (JSON.parse(fields.media) as Array<{ media: string }>).map(
              (item) => resolveTelegramTestUpload({ ...fields, photo: item.media }, "photo").name,
            )
          : [resolveTelegramTestUpload(fields, "document").name],
      );
      expect(names).toEqual([
        "album-0.png",
        "album-1.png",
        "report.pdf",
        "album-2.png",
        "album-3.png",
      ]);
    },
  );

  it.each(["unknown", "too-wide"] as const)(
    "uses a document when photo dimensions are %s",
    async (shape) => {
      vi.spyOn(mediaRuntime, "getImageMetadata").mockResolvedValue(
        shape === "unknown" ? null : { width: 4000, height: 100 },
      );
      await sendMessageTelegram("123", "Caption", photoOptions());
      expectMethods("sendDocument");
      expect(
        Buffer.from(await resolveTelegramTestUpload(requests[0]!.fields, "document").arrayBuffer()),
      ).toEqual(await fs.readFile(photoPath));
    },
  );

  it("consumes an implicit first reply on media before its oversized caption follow-up", async () => {
    await sendMessageTelegram("123", "A".repeat(1100), {
      ...photoOptions(),
      replyToMessageId: 7,
      replyToIdSource: "implicit",
      replyToMode: "first",
      messageEffectId: effectId,
    });
    expect(fieldValues("reply_to_message_id")).toEqual(["7", undefined]);
    expect(fieldValues("message_effect_id")).toEqual([effectId, undefined]);
  });

  it("preserves a mismatched native venue receipt", async () => {
    fixture.responseFor = () => ({
      message_id: 303,
      message_thread_id: 100,
      chat: { id: -100123, type: "supergroup" },
    });
    await expectPartial(
      sendLocationTelegram(
        "-100123:topic:99",
        {
          latitude: 48.858844,
          longitude: 2.294351,
          name: "Eiffel Tower",
          address: "Champ de Mars",
        },
        requestOptions(),
      ),
      ["303"],
      { threadId: "100" },
    );
    expectMethods("sendVenue");
  });

  it.each(["message tool", "streamed reply"] as const)(
    "sends a refused voice file from a %s as a document",
    async (entry) => {
      rejections.push(voiceForbidden);
      const result =
        entry === "message tool"
          ? await sendMessageTelegram("123:topic:77", "Caption", {
              ...mediaOptions(),
              mediaUrl: voicePath,
              asVoice: true,
              replyToMessageId: 7,
              silent: true,
              buttons,
            })
          : await deliver([{ mediaUrl: voicePath, audioAsVoice: true }]);
      expectMethods("sendVoice", "sendDocument");
      expect(requests[1]!.fields.disable_content_type_detection).toBe("true");
      expect(resolveTelegramTestUpload(requests[1]!.fields, "document").name).toBe("note.ogg");
      if (entry === "message tool") {
        for (const key of [
          "caption",
          "message_thread_id",
          "reply_to_message_id",
          "reply_markup",
          "disable_notification",
        ]) {
          expect(requests[1]!.fields[key], key).toBeDefined();
          expect(requests[1]!.fields[key], key).toEqual(requests[0]!.fields[key]);
        }
      } else {
        expect(result).toMatchObject({ delivered: true });
      }
    },
  );

  it.each(["accepted", "rejected"] as const)(
    "reports a refused voice file only when its document is %s",
    async (outcome) => {
      rejections.push(voiceForbidden, ...(outcome === "rejected" ? [documentInvalid] : []));
      const result = await sendMessageTelegram("123:topic:77", "Caption", {
        ...mediaOptions(),
        mediaUrl: voicePath,
        asVoice: true,
      });
      expect(result.receipt?.parts.map(({ kind, media }) => ({ kind, media }))).toEqual([
        outcome === "accepted"
          ? { kind: "media" }
          : { kind: "text", media: [{ index: 0, outcome: "not_sent" }] },
      ]);
    },
  );

  it("reports a refused voice file once when its text needs two messages", async () => {
    rejections.push(voiceForbidden);
    const reported: TelegramSendResult[] = [];
    const result = await sendMessageTelegram("123", "x".repeat(4001), {
      ...mediaOptions(),
      cfg: configWith({ richMessages: false }),
      mediaUrls: [voicePath, photoPath],
      asVoice: true,
      isSpeech: true,
      textLimit: 4000,
      onDeliveryResult: (delivery) => {
        reported.push(structuredClone(delivery));
      },
    });
    expectMethods("sendVoice", "sendMessage", "sendMessage", "sendPhoto");
    const expected = [
      { kind: "text", media: [{ index: 0, outcome: "not_sent" }] },
      { kind: "text" },
      { kind: "media" },
    ];
    for (const parts of [
      reported.flatMap(({ receipt }) => receipt!.parts),
      result.receipt!.parts,
    ]) {
      expect(parts.map(({ kind, media }) => ({ kind, media }))).toEqual(expected);
    }
  });

  it("reports the place of a refused voice file that follows a refused photo", async () => {
    fixture.handleRequest = (method, _fields, response) => {
      if (method === "sendMessage") {
        return false;
      }
      response.statusCode = 400;
      response.end(
        JSON.stringify({
          ok: false,
          error_code: 400,
          description: method === "sendVoice" ? voiceForbidden : documentInvalid,
        }),
      );
      return true;
    };
    await expect(
      sendMessageTelegram("123", "Spoken text", {
        ...mediaOptions(),
        mediaUrls: [photoPath, voicePath],
        asVoice: true,
        isSpeech: true,
      }),
    ).rejects.toMatchObject({
      deliveryResult: {
        receipt: { parts: [{ kind: "text", media: [{ index: 1, outcome: "not_sent" }] }] },
      },
    });
  });

  it("keeps the voice error when the document is refused and there is no text", async () => {
    rejections.push(voiceForbidden, documentInvalid, voiceForbidden, documentInvalid);
    await expect(
      sendMessageTelegram("123", "", { ...mediaOptions(), mediaUrl: voicePath, asVoice: true }),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining(voiceForbidden) }),
    });
    expectMethods("sendVoice", "sendDocument", "sendVoice", "sendDocument");
  });

  it.each(["message tool", "message tool without text", "reply"] as const)(
    "sends nothing twice when the connection drops during the document of a %s",
    async (entry) => {
      rejections.push(voiceForbidden, { resetConnection: true });
      const text = entry === "message tool without text" ? "" : "Caption";
      const error = await (
        entry === "reply"
          ? deliver([{ text, mediaUrl: voicePath, audioAsVoice: true }])
          : sendMessageTelegram("123", text, {
              ...mediaOptions(),
              mediaUrl: voicePath,
              asVoice: true,
            })
      ).then(
        () => undefined,
        (sendError: unknown) => sendError,
      );
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain("VOICE_MESSAGES_FORBIDDEN");
      expectMethods("sendVoice", "sendDocument");
    },
  );

  it.each([
    [403, { error_code: 403, description: "Forbidden: bot was blocked by the user" }],
    [
      429,
      {
        error_code: 429,
        description: "Too Many Requests: retry after 0",
        parameters: { retry_after: 0 },
      },
    ],
  ] as const)(
    "handles a %s on the document of a refused voice file like on any document",
    async (_code, rejection) => {
      const report = path.join(fixture.mediaDir, "ordinary.txt");
      await fs.writeFile(report, "report");
      const send = async (options: { mediaUrl: string; asVoice?: boolean }) => {
        requests.length = 0;
        const outcome = await sendMessageTelegram("123", "Caption", {
          ...mediaOptions(),
          ...options,
        }).then(
          () => "sent",
          (error: unknown) => String(error),
        );
        rejections.length = 0;
        return { outcome, methods: requests.map(({ method }) => method) };
      };
      rejections.push(...Array<typeof rejection>(8).fill(rejection));
      const ordinary = await send({ mediaUrl: report });
      rejections.push(voiceForbidden, ...Array<typeof rejection>(8).fill(rejection));
      const refused = await send({ mediaUrl: voicePath, asVoice: true });
      expect(ordinary.outcome).toContain(rejection.description);
      expect(refused).toEqual({ ...ordinary, methods: ["sendVoice", ...ordinary.methods] });
    },
  );

  it.each(["core delivery", "reply"] as const)(
    "keeps a chosen voice file next to a speech block on %s",
    async (entry) => {
      rejections.push(voiceForbidden);
      const payload = setReplyPayloadMetadata(
        { text: "Caption", mediaUrl: voicePath, audioAsVoice: true },
        { tts: { tagged: true, text: "Spoken aside" } },
      );
      await (entry === "reply"
        ? deliver([payload])
        : sendTelegramPayloadMessages({
            send: sendMessageTelegram,
            sendLocation: vi.fn(),
            react: vi.fn(),
            to: "123",
            payload,
            baseOpts: mediaOptions(),
          }));
      expectMethods("sendVoice", "sendDocument");
      expect(requests[1]!.fields.caption).toBe("Caption");
    },
  );

  it("never shows spoken-only text of a refused answer read aloud", async () => {
    rejections.push(voiceForbidden, voiceForbidden);
    const spokenText = "Only spoken";
    await expect(
      sendTelegramPayloadMessages({
        send: sendMessageTelegram,
        sendLocation: vi.fn(),
        react: vi.fn(),
        to: "123",
        payload: {
          mediaUrl: voicePath,
          audioAsVoice: true,
          spokenText,
        },
        baseOpts: mediaOptions(),
      }),
    ).rejects.toThrow("Not delivered: note.ogg");
    expectMethods("sendVoice", "sendVoice");
  });

  it.each(["core delivery", "reply"] as const)(
    "keeps an answer read aloud as text on %s",
    async (entry) => {
      rejections.push(voiceForbidden);
      const spokenText = "Spoken answer";
      const voice = { mediaUrl: voicePath, audioAsVoice: true, spokenText };
      if (entry === "core delivery") {
        await sendTelegramPayloadMessages({
          send: sendMessageTelegram,
          sendLocation: vi.fn(),
          react: vi.fn(),
          to: "123",
          payload: { ...voice, text: spokenText },
          baseOpts: mediaOptions(),
        });
      } else {
        await deliver([voice]);
      }
      expectMethods("sendVoice", "sendMessage");
      expect(requests[1]!.fields.text).toBe(spokenText);
    },
  );

  const button = { label: "Retry", value: "retry" };
  const visibleExtras = {
    "presentation buttons": { presentation: { blocks: [{ type: "buttons", buttons: [button] }] } },
    "presentation text": { presentation: { blocks: [{ type: "text", text: "Block text" }] } },
    "presentation title": {
      presentation: { title: "Title", blocks: [{ type: "buttons", buttons: [button] }] },
    },
    "interactive buttons": { interactive: { blocks: [{ type: "buttons", buttons: [button] }] } },
    "interactive text": { interactive: { blocks: [{ type: "text", text: "Block text" }] } },
    "interactive select": {
      interactive: { blocks: [{ type: "select", placeholder: "Pick", options: [button] }] },
    },
    "channel buttons": { channelData: { telegram: { buttons } } },
  } satisfies Record<string, ReplyPayload>;

  it.each(
    Object.entries(visibleExtras).flatMap(([name, extra]) => [
      [name, "core delivery", extra] as const,
      [name, "reply", extra] as const,
    ]),
  )("sends text, never the audio, for a refused spoken answer with %s on %s", async (...row) => {
    const [, entry, extra] = row;
    rejections.push(voiceForbidden);
    const payload = {
      mediaUrl: voicePath,
      audioAsVoice: true,
      spokenText: "Only spoken",
      ...extra,
    };
    await (entry === "reply" ? deliver([payload]) : deliverThroughCore(payload));
    expectMethods("sendVoice", "sendMessage");
  });

  it("sends the rewritten text instead of the original audio when voice messages are blocked", async () => {
    hooks({ hookName: "message_sending", handler: () => ({ content: "Rewritten" }) });
    rejections.push(voiceForbidden);
    const spokenText = "Only spoken";
    await deliver([
      setReplyPayloadMetadata(
        { mediaUrl: voicePath, audioAsVoice: true, spokenText },
        { tts: { tagged: true, text: spokenText } },
      ),
    ]);
    expectMethods("sendVoice", "sendMessage");
    expect(requests[1]!.fields.text).toBe("Rewritten");
  });

  it.each(["core delivery", "reply"] as const)(
    "keeps the audio back when speech is only marked on %s",
    async (entry) => {
      rejections.push(voiceForbidden);
      const payload = {
        text: "Choose an option.",
        mediaUrl: voicePath,
        audioAsVoice: true,
        spokenText: "",
      };
      await (entry === "reply" ? deliver([payload]) : deliverThroughCore(payload));
      expectMethods("sendVoice", "sendMessage");
      expect(requests[1]!.fields.text).toBe("Choose an option.");
    },
  );

  it.each([
    { entry: "core delivery", methods: ["sendVoice", "sendVoice"] },
    { entry: "reply", methods: ["sendVoice", "sendVoice", "sendMessage"] },
  ])(
    "keeps the audio back when a plugin empties a refused spoken answer on $entry",
    async ({ entry, methods }) => {
      hooks({ hookName: "message_sending", handler: () => ({ content: "" }) });
      rejections.push(voiceForbidden, voiceForbidden);
      const payload = { mediaUrl: voicePath, audioAsVoice: true, spokenText: "Only spoken" };
      await Promise.allSettled([
        entry === "reply" ? deliver([payload]) : deliverThroughCore(payload),
      ]);
      expectMethods(...methods);
      expect(requests[2]?.fields.text).toBe(
        entry === "reply" ? "⚠️ note.ogg: Delivery failed. Try again." : undefined,
      );
    },
  );

  it("still sends an oversized photo of an answer read aloud as a document", async () => {
    rejections.push("Bad Request: PHOTO_INVALID_DIMENSIONS");
    await sendMessageTelegram("123", "Caption", {
      ...photoOptions(),
      asVoice: true,
      isSpeech: true,
    });
    expectMethods("sendPhoto", "sendDocument");
  });

  it("keeps durable voice privacy fallback context on a rich account", async () => {
    rejections.push("Bad Request: VOICE_MESSAGES_FORBIDDEN");
    await sendMessageTelegram("123:topic:77", "Hello **there**", {
      ...mediaOptions(),
      cfg: configWith({ richMessages: true }),
      mediaUrl: voicePath,
      asVoice: true,
      isSpeech: true,
      replyToMessageId: 7,
      silent: true,
      buttons,
    });
    expectMethods("sendVoice", "sendRichMessage");
    expect(requests[1]!.fields).toMatchObject({
      message_thread_id: 77,
      disable_notification: true,
      reply_markup: { inline_keyboard: buttons },
      reply_parameters: { message_id: 7 },
    });
  });

  it("enforces the configured upload limit before reaching Telegram", async () => {
    await expect(
      sendMessageTelegram("123", "", {
        ...photoOptions(),
        cfg: configWith({ mediaMaxMb: 1 / (1024 * 1024) }),
      }),
    ).rejects.toMatchObject({ name: "ImageOptimizationLimitError", maxBytes: 1 });
    expect(requests).toEqual([]);
  });

  it("sends WAV media requested as voice using sendAudio", async () => {
    mockAudio("audio/wav", "note.wav");
    await sendMessageTelegram("123", "Caption", {
      ...requestOptions(),
      mediaUrl: "https://example.com/audio",
      asVoice: true,
    });
    expectMethods("sendAudio");
    expect(await resolveTelegramTestUpload(requests[0]!.fields, "audio").text()).toBe(
      "audio-bytes",
    );
  });

  it.each([
    { entry: "durable", method: "sendVoice", format: "ogg", asVoice: true },
    { entry: "durable", method: "sendAudio", format: "mp3", asVoice: false },
    { entry: "streaming", method: "sendVoice", format: "ogg", asVoice: true },
    { entry: "streaming", method: "sendAudio", format: "mp3", asVoice: false },
    { entry: "durable", method: "sendAudio", format: "m4a", asVoice: false },
    { entry: "streaming", method: "sendAudio", format: "m4a", asVoice: false },
  ] as const)(
    "sends the rounded $format duration without ffprobe in $entry $method uploads",
    async ({ entry, method, format, asVoice }) => {
      vi.spyOn(mediaRuntime, "runFfprobe").mockRejectedValue(new Error("ffprobe unavailable"));
      if (format === "ogg") {
        mockAudio("audio/ogg", "clip.ogg", createOggOpus(12.6));
      } else if (format === "m4a") {
        mockAudio("audio/mp4", "clip.m4a", createM4a(12.6));
      } else {
        mockAudio("audio/mpeg", "clip.mp3", createMp3(12.6));
      }
      const mediaUrl = "https://example.com/clip";
      if (entry === "durable") {
        await sendMessageTelegram("123", "", { cfg, api: bot.api, mediaUrl, asVoice });
      } else {
        await deliver([{ mediaUrl, audioAsVoice: asVoice }]);
      }
      expectMethods(method);
      expect(String(requests[0]!.fields.duration)).toBe("13");
    },
  );

  it.each([
    { name: "has no samples", buffer: createOggOpus(0) },
    { name: "is truncated", buffer: createOggOpus(12.6).subarray(0, 40) },
    { name: "is not audio", buffer: Buffer.from("audio-bytes") },
  ])("still sends a voice note without a duration when the file $name", async ({ buffer }) => {
    mockAudio("audio/ogg", "clip.ogg", buffer);
    await sendMessageTelegram("123", "", {
      cfg,
      api: bot.api,
      mediaUrl: "https://example.com/clip",
      asVoice: true,
    });
    expectMethods("sendVoice");
    expect(requests[0]!.fields.duration).toBeUndefined();
  });

  it("does not claim delivery when all text is rejected as empty", async () => {
    const description = "text must be non-empty";
    rejections.push(`Bad Request: ${description}`, `Bad Request: ${description}`);
    await expect(sendMessageTelegram("123", "\u200b", { cfg, api: bot.api })).rejects.toThrow(
      description,
    );
    expectMethods("sendMessage", "sendMessage");
  });

  it("keeps authored link destinations through an HTML rejection", async () => {
    rejections.push("Bad Request: can't parse entities");
    await sendMessageTelegram("123", "Read [docs](https://example.com/guide)", requestOptions());
    expect(fieldValues("text")).toEqual([
      'Read <a href="https://example.com/guide">docs</a>',
      "Read docs (https://example.com/guide)",
    ]);
    const text = "[reference]: https://example.com";
    await editMessageTelegram("123", 321, text, {
      ...requestOptions(),
      cfg: configWith({ richMessages: true }),
    });
    expect(requests.at(-1)).toEqual({
      method: "editMessageText",
      fields: { chat_id: "123", message_id: 321, text },
    });
  });
});
