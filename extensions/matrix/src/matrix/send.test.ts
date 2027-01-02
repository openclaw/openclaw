import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MatrixEvent } from "matrix-js-sdk/lib/matrix.js";
import type * as TableRuntime from "openclaw/plugin-sdk/markdown-table-runtime";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import type * as ChunkRuntime from "openclaw/plugin-sdk/reply-chunking";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../../runtime-api.js";
import { getMatrixRuntime, setMatrixRuntime } from "../runtime.js";
import { installMatrixTestRuntime, resetMatrixTestStores } from "../test-runtime.js";
import type { CoreConfig } from "../types.js";
import {
  loadMatrixDeliveryPlan,
  reconcileMatrixUnknownSend,
  resolveMatrixDurableDeliveryIdentity,
} from "./delivery-plan.js";
import { createMatrixDraftStream } from "./draft-stream.js";
import { markdownToMatrixBody, markdownToMatrixHtml } from "./format.js";
import { createBundledReplacementEvent } from "./monitor/test-events.js";
import { matrixEventToRaw } from "./sdk/event-helpers.js";
import { MatrixUnsentPlaintextError } from "./sdk/send-currentness.js";
import {
  chunkMatrixText,
  editMessageMatrix,
  sendMessageMatrix,
  sendPollMatrix,
  sendSingleTextMessageMatrix,
  sendTypingMatrix,
} from "./send.js";
import {
  createEncryptedMediaPayload,
  makeClient,
  makeEncryptedMediaClient,
  registerMatrixMediaTests,
} from "./send.test-support.js";
import { MatrixMissingAttachmentError } from "./send/missing-attachment.js";

const loadOutboundMediaFromUrlMock = vi.hoisted(() => vi.fn());
const loadConfigMock = vi.fn(() => ({}));
const withResolvedRuntimeMatrixClientMock = vi.hoisted(() => vi.fn());
const getImageMetadataMock = vi.fn().mockResolvedValue(null);
const resizeToJpegMock = vi.fn();
const mediaKindFromMimeMock = vi.fn((_mime: string | null | undefined) => "image");
const isVoiceCompatibleAudioMock = vi.fn(
  (_options: { contentType?: string | null; fileName?: string | null }) => false,
);
const { resolveTextChunkLimitMock, resolveMarkdownTableModeMock } = vi.hoisted(() => ({
  resolveTextChunkLimitMock: vi.fn<typeof ChunkRuntime.resolveTextChunkLimit>(() => 4000),
  resolveMarkdownTableModeMock: vi.fn<typeof TableRuntime.resolveMarkdownTableMode>(() => "code"),
}));
const chunkMarkdownTextWithModeMock = vi.fn<
  (text: string, limit?: number, mode?: unknown) => string[]
>((text) => (text ? [text] : []));

vi.mock("openclaw/plugin-sdk/plugin-config-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/plugin-config-runtime")>(
    "openclaw/plugin-sdk/plugin-config-runtime",
  );
  return {
    ...actual,
    requireRuntimeConfig: vi.fn((cfg: unknown) => cfg ?? loadConfigMock()),
  };
});

vi.mock("openclaw/plugin-sdk/markdown-table-runtime", () => ({
  resolveMarkdownTableMode: resolveMarkdownTableModeMock,
}));

vi.mock("openclaw/plugin-sdk/reply-chunking", () => ({
  resolveTextChunkLimit: resolveTextChunkLimitMock,
}));

vi.mock("openclaw/plugin-sdk/outbound-media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/outbound-media")>()),
  loadOutboundMediaFromUrl: loadOutboundMediaFromUrlMock,
}));

vi.mock("./client-bootstrap.js", () => ({
  withResolvedRuntimeMatrixClient: withResolvedRuntimeMatrixClientMock,
}));

const runtimeStub = {
  config: {
    current: () => loadConfigMock(),
  },
  media: {
    mediaKindFromMime: (mime?: string | null) => mediaKindFromMimeMock(mime),
    isVoiceCompatibleAudio: (opts: { contentType?: string | null; fileName?: string | null }) =>
      isVoiceCompatibleAudioMock(opts),
    getImageMetadata: (...args: unknown[]) => getImageMetadataMock(...args),
    resizeToJpeg: (...args: unknown[]) => resizeToJpegMock(...args),
  },
  channel: {
    text: {
      resolveChunkMode: () => "length",
      chunkMarkdownTextWithMode: (text: string, limit: number, mode: unknown) =>
        chunkMarkdownTextWithModeMock(text, limit, mode),
    },
  },
} as unknown as PluginRuntime;

const requireRecord = createRequireRecord("object", "expected-label");

function createMatrixTestDecryptionFailure(event: MatrixEvent) {
  const failed = new MatrixEvent({
    ...event.event,
    type: "m.room.message",
    content: {
      msgtype: "m.bad.encrypted",
      body: "Synthetic missing session key",
      "m.relates_to": event.getWireContent()["m.relates_to"],
    },
  });
  vi.spyOn(failed, "isDecryptionFailure").mockReturnValue(true);
  return failed;
}

function mockCallArg(
  mock: { mock: { calls: Array<Array<unknown>> } },
  label: string,
  argIndex: number,
) {
  const call = mock.mock.calls[0];
  if (!call) {
    throw new Error(`expected ${label} call`);
  }
  return call[argIndex];
}

function sentContent(index = 0) {
  return requireRecord(sendMessage.mock.calls[index]?.[1], `sent content ${index}`);
}

function newContent(content: Record<string, unknown>) {
  return requireRecord(content["m.new_content"], "new content");
}

function splitTextAtLimit(text: string, limit = text.length): string[] {
  return Array.from({ length: Math.ceil(text.length / limit) }, (_, index) =>
    text.slice(index * limit, (index + 1) * limit),
  );
}

function resetMatrixSendRuntimeMocks() {
  setMatrixRuntime(runtimeStub);
  loadOutboundMediaFromUrlMock.mockReset().mockResolvedValue({
    buffer: Buffer.from("media"),
    fileName: "photo.png",
    contentType: "image/png",
    kind: "image",
  });
  loadConfigMock.mockReset().mockReturnValue({});
  withResolvedRuntimeMatrixClientMock
    .mockReset()
    .mockImplementation(
      async (
        opts: { client?: import("./sdk.js").MatrixClient },
        run: (resolved: import("./sdk.js").MatrixClient) => Promise<unknown>,
      ) => {
        if (!opts.client) {
          throw new Error("test Matrix client is required");
        }
        return await run(opts.client);
      },
    );
  getImageMetadataMock.mockReset().mockResolvedValue(null);
  resizeToJpegMock.mockReset();
  mediaKindFromMimeMock.mockReset().mockReturnValue("image");
  isVoiceCompatibleAudioMock.mockReset().mockReturnValue(false);
  resolveTextChunkLimitMock.mockReset().mockReturnValue(4000);
  resolveMarkdownTableModeMock.mockReset().mockReturnValue("code");
  chunkMarkdownTextWithModeMock
    .mockReset()
    .mockImplementation((text: string) => (text ? [text] : []));
}

let { client, sendMessage, sendEvent, getEvent, getRelations, uploadContent } = makeClient();
beforeEach(() => {
  vi.clearAllMocks();
  resetMatrixSendRuntimeMocks();
  ({ client, sendMessage, sendEvent, getEvent, getRelations, uploadContent } = makeClient());
});

function send(text: string, opts: Partial<Parameters<typeof sendMessageMatrix>[2]> = {}) {
  return sendMessageMatrix("room:!room:example", text, { client, cfg: {}, ...opts });
}

function edit(text: string, opts: Partial<Parameters<typeof editMessageMatrix>[3]> = {}) {
  return editMessageMatrix("room:!room:example", "$original", text, { client, cfg: {}, ...opts });
}

function mockDurableSend(
  accept: (transactionId: string) => string,
  eventType: "m.room.message" | "m.room.encrypted" = "m.room.message",
) {
  sendMessage.mockImplementation(async (...args: Parameters<typeof client.sendMessage>) => {
    const [roomId, , transactionId, beforeWireDispatch] = args;
    if (!transactionId || !beforeWireDispatch) {
      throw new Error("expected durable Matrix dispatch context");
    }
    await beforeWireDispatch({
      roomId,
      eventType,
      transactionId,
      requestPath: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${eventType}/${transactionId}`,
    });
    return accept(transactionId);
  });
}

function chunksFor(text: string, limit: number) {
  resolveTextChunkLimitMock.mockReturnValue(limit);
  chunkMarkdownTextWithModeMock.mockImplementation(splitTextAtLimit);
  return chunkMatrixText(text, { cfg: {}, tableMode: "block" }).chunks;
}

describe("Matrix formatted chunk boundaries", () => {
  it("closes and reopens spoilers without exposing chunked secret text", () => {
    const secret = "secret ".repeat(8).trim();
    const chunks = chunksFor(`before ||${secret}|| after`, 20);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 20)).toBe(true);
    for (const chunk of chunks) {
      expect(markdownToMatrixBody(chunk)).not.toContain("secret");
      expect(markdownToMatrixHtml(chunk)).not.toContain("||");
    }
  });

  it("does not pair an unmatched paragraph delimiter with a later spoiler", () => {
    const secret = "secret ".repeat(8).trim();
    const chunks = chunksFor(`first ||\n\nsecond ||${secret}||`, 20);

    expect(chunks.join("")).toContain("[Spoiler]");
    expect(chunks.every((chunk) => !markdownToMatrixBody(chunk).includes("secret"))).toBe(true);
  });

  it("keeps underline-looking tags in code and link metadata literal", () => {
    const markdown = `\`<ins>\` \\<u> [x](https://example.test "literal <u>") ${"plain ".repeat(8)}`;
    const chunks = chunksFor(markdown, 20);

    expect(chunks.join("")).toBe(markdown);
  });

  it("keeps spoiler and underline nesting valid across chunks", () => {
    const markdown = `||<u><ins>nested</ins> ${"nested ".repeat(8).trim()}</u>||`;
    const chunks = chunksFor(markdown, 24);

    expect(chunks.length).toBeGreaterThan(1);
    const text = chunks.map((chunk) => {
      expect(chunk.length).toBeLessThanOrEqual(24);
      const html = markdownToMatrixHtml(chunk);
      const match = html.match(/^<p><span data-mx-spoiler><u>([^<]+)<\/u><\/span><\/p>$/u);
      expect(match).not.toBeNull();
      return match?.[1];
    });
    expect(text.join("")).toBe("nested ".repeat(9).trim());
  });

  it("preserves indentation after a native table segment", () => {
    const table = "| A | B |\n|---|---|\n| 1 | 2 |";
    const code = "    indented code";
    const chunks = chunksFor(`${"prose ".repeat(10)}\n\n${table}\n\n${code}`, 40);

    expect(chunks).toContain(code);
    expect(chunks).toContain(table);
    expect(markdownToMatrixHtml(table, { tableMode: "block" })).toContain("<table>");
  });

  it("recognizes aligned tables and ignores table examples inside fences", () => {
    const aligned = "| A | B |\n| ---: | :---: |\n| 1 | 2 |\n| 3 | 4 |";
    expect(chunksFor(aligned, 35).join("\n")).toContain("• B:");

    const fenced = `\`\`\`\n${aligned}\n\`\`\``;
    expect(chunksFor(fenced, 35).join("")).toBe(fenced);

    const shortDivider = "A|B\n-| -\nbar";
    expect(chunksFor(shortDivider, 8).join("\n")).toContain("**bar**");
  });
});

describe("sendMessageMatrix durable delivery", () => {
  let stateDir = "";

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-matrix-send-plan-"));
    installMatrixTestRuntime({
      stateDir,
      cfg: {},
      channel: runtimeStub.channel,
    });
    setMatrixRuntime({ ...getMatrixRuntime(), media: runtimeStub.media });
  });

  afterEach(async () => {
    await resetMatrixTestStores();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("dispatches fractional BMP and astral limits through the real send path", async () => {
    chunkMarkdownTextWithModeMock.mockImplementation((text) => Array.from(text));
    for (const [limit, text, bodies] of [
      [0.5, "ABCD", ["A", "B", "C", "D"]],
      [1.5, "😀😀", ["😀", "😀"]],
      [1.5, "😀AB", ["😀", "A", "B"]],
      [1, "😀AB", ["😀", "A", "B"]],
    ] as const) {
      const fixture = makeClient();
      resolveTextChunkLimitMock.mockReturnValue(limit);
      await send(text, { client: fixture.client });
      expect(fixture.sendMessage).toHaveBeenCalledTimes(bodies.length);
      expect(
        fixture.sendMessage.mock.calls.map((call) => requireRecord(call[1], "content").body),
      ).toEqual(bodies);
    }
  });

  it("persists the complete event plan before the first provider dispatch", async () => {
    const deliveryIdentity = resolveMatrixDurableDeliveryIdentity({
      queueId: "queue-1",
      partIndex: 0,
      partCount: 1,
    });
    if (!deliveryIdentity) {
      throw new Error("expected durable Matrix identity");
    }
    const dispatch = vi.fn(async () => {
      await expect(
        loadMatrixDeliveryPlan({
          identity: deliveryIdentity,
          accountId: "default",
          roomId: "!room:example",
          transactionScopeId: "scope-1",
          wireEventType: "m.room.message",
        }),
      ).resolves.not.toBeNull();
    });
    mockDurableSend(() => "$event-1");

    const result = await send("durable", {
      accountId: "default",
      deliveryQueueId: "queue-1",
      deliveryPartIndex: 0,
      deliveryPartCount: 1,
      onPlatformSendDispatch: dispatch,
    });

    expect(result.messageId).toBe("$event-1");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(sendMessage.mock.calls[0]?.[2]).toMatch(/^oc_/);
  });

  it.each([false, true])(
    "rebuilds refused media only if no earlier send could have reached the room (lost response=%s)",
    async (lostResponse) => {
      const opts = {
        accountId: "default",
        mediaUrl: "photo.png",
        deliveryQueueId: "retry-media",
        deliveryPartIndex: 0,
        deliveryPartCount: 1,
        onPlatformSendDispatch: vi.fn(async () => {}),
        onDeliveryResult: vi.fn(),
      };
      if (lostResponse) {
        mockDurableSend(() => {
          throw new Error("response lost");
        });
        await expect(send("photo", opts)).rejects.toThrow("response lost");
        await resetMatrixTestStores();
      }
      mockDurableSend(() => {
        throw new MatrixUnsentPlaintextError("encryption changed");
      });
      const refused = send("photo", opts);
      if (lostResponse) {
        await expect(refused).rejects.toBeInstanceOf(MatrixUnsentPlaintextError);
      } else {
        await expect(refused).rejects.toMatchObject({
          code: "OPENCLAW_PLATFORM_MESSAGE_NOT_DISPATCHED",
          retryable: true,
        });
      }
      expect(opts.onPlatformSendDispatch).toHaveBeenCalledTimes(lostResponse ? 2 : 1);
      expect(opts.onDeliveryResult).not.toHaveBeenCalled();
      const txn = sendMessage.mock.calls[0]?.[2];
      expect(txn).toMatch(/^oc_/);
      await resetMatrixTestStores();
      ({ client, sendMessage, uploadContent } = makeEncryptedMediaClient());
      mockDurableSend(() => "$encrypted", "m.room.encrypted");
      const retry = send("photo", opts);
      if (lostResponse) {
        await expect(retry).rejects.toThrow("no longer matches the active delivery target");
        expect(uploadContent).not.toHaveBeenCalled();
        expect(sendMessage).not.toHaveBeenCalled();
        return;
      }
      await expect(retry).resolves.toMatchObject({ messageId: "$encrypted" });
      expect(uploadContent).toHaveBeenCalledOnce();
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(sendMessage.mock.calls[0]?.[2]).toBe(txn);
      expect(sentContent()).not.toHaveProperty("url");
      expect(sentContent()).toMatchObject({ file: { url: "mxc://example/file" } });
      expect(opts.onDeliveryResult).toHaveBeenCalledOnce();
    },
  );

  it("recovers actual media reply relations after losing the overflow response", async () => {
    resolveTextChunkLimitMock.mockReturnValue(6);
    chunkMarkdownTextWithModeMock.mockImplementation((text: string) => text.split("|"));
    const acceptedTransactions = new Map<string, string>();
    mockDurableSend((transactionId) => {
      const existingId = acceptedTransactions.get(transactionId);
      if (existingId) {
        return existingId;
      }
      const eventId = acceptedTransactions.size === 0 ? "$image" : "$overflow";
      acceptedTransactions.set(transactionId, eventId);
      if (eventId === "$overflow") {
        throw new Error("provider response lost");
      }
      return eventId;
    });
    const payload = { text: "first|second", mediaUrl: "file:///tmp/photo.png" };
    const onDeliveryResult = vi.fn();
    await expect(
      send(payload.text, {
        accountId: "default",
        mediaUrl: payload.mediaUrl,
        onDeliveryResult,
        replyToId: "$reply",
        deliveryQueueId: "queue-media",
        deliveryPartIndex: 0,
        deliveryPartCount: 1,
      }),
    ).rejects.toThrow("provider response lost");
    expect(
      onDeliveryResult.mock.calls.map(([result]) => [result.messageId, result.content]),
    ).toEqual([["$image", "first"]]);
    expect(sentContent(0)["m.relates_to"]).toEqual({
      "m.in_reply_to": { event_id: "$reply" },
    });
    expect(sentContent(1)).not.toHaveProperty("m.relates_to");
    withResolvedRuntimeMatrixClientMock.mockImplementationOnce(
      async (_opts: unknown, run: (resolved: typeof client) => Promise<unknown>) =>
        await run(client),
    );

    const recovered = await reconcileMatrixUnknownSend({
      cfg: {},
      queueId: "queue-media",
      channel: "matrix",
      to: "room:!room:example",
      accountId: "default",
      enqueuedAt: 1,
      payloads: [payload],
      retryCount: 0,
      effectiveReplyToId: "$reply",
    });

    expect(recovered.status).toBe("sent");
    if (recovered.status !== "sent") {
      throw new Error("expected recovered Matrix delivery");
    }
    expect(uploadContent).toHaveBeenCalledOnce();
    expect(acceptedTransactions.size).toBe(2);
    expect(sendMessage.mock.calls.slice(2).map((call) => call.slice(0, 3))).toEqual(
      sendMessage.mock.calls.slice(0, 2).map((call) => call.slice(0, 3)),
    );
    expect(recovered.messageId).toBe("$overflow");
    expect(recovered.receipt).toMatchObject({
      primaryPlatformMessageId: "$image",
      platformMessageIds: ["$image", "$overflow"],
      parts: [
        { platformMessageId: "$image", kind: "media", index: 0, replyToId: "$reply" },
        { platformMessageId: "$overflow", kind: "text", index: 1 },
      ],
    });
    expect(recovered.receipt?.parts[1]).not.toHaveProperty("replyToId");
  });

  it("keeps a captioned durable missing file on raw 404 without dispatch or a plan", async () => {
    mockDurableSend(() => "$text");
    const failure = new MediaFetchError("http_error", "missing", { status: 404 });
    loadOutboundMediaFromUrlMock.mockRejectedValue(failure);
    const onPlatformSendDispatch = vi.fn();
    const opts = {
      accountId: "default",
      mediaUrl: "https://example.org/missing.pdf",
      deliveryQueueId: "queue-missing-file",
      deliveryPartIndex: 0,
      deliveryPartCount: 1,
      onPlatformSendDispatch,
    };
    await expect(send("Answer", opts)).rejects.toBe(failure);
    await expect(send("Answer", opts)).rejects.toBe(failure);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(onPlatformSendDispatch).not.toHaveBeenCalled();
    const deliveryIdentity = resolveMatrixDurableDeliveryIdentity({
      queueId: "queue-missing-file",
      partIndex: 0,
      partCount: 1,
    });
    if (!deliveryIdentity) {
      throw new Error("expected durable Matrix identity");
    }
    await expect(
      loadMatrixDeliveryPlan({
        identity: deliveryIdentity,
        accountId: "default",
        roomId: "!room:example",
        transactionScopeId: "scope-1",
        wireEventType: "m.room.message",
      }),
    ).resolves.toBeNull();
  });

  it("sends the file on durable retry when a missing attachment becomes available", async () => {
    mockDurableSend(() => "$file");
    loadOutboundMediaFromUrlMock
      .mockRejectedValueOnce(new MediaFetchError("http_error", "missing", { status: 404 }))
      .mockResolvedValueOnce({
        buffer: Buffer.from("pdf"),
        fileName: "report.pdf",
        contentType: "application/pdf",
        kind: "document",
      });
    const opts = {
      accountId: "default",
      mediaUrl: "https://example.org/report.pdf",
      deliveryQueueId: "queue-missing-then-found",
      deliveryPartIndex: 0,
      deliveryPartCount: 1,
    };
    await expect(send("Answer", opts)).rejects.toMatchObject({ status: 404 });
    expect(sendMessage).not.toHaveBeenCalled();
    const result = await send("Answer", opts);
    expect(result.messageId).toBe("$file");
    expect(result.receipt?.parts).toMatchObject([{ platformMessageId: "$file", kind: "media" }]);
    expect(sendMessage).toHaveBeenCalledOnce();
  });
});

registerMatrixMediaTests({
  send,
  sentContent,
  loadOutboundMediaFromUrlMock,
  mediaKindFromMimeMock,
  isVoiceCompatibleAudioMock,
  get sendMessage() {
    return sendMessage;
  },
});

describe("sendMessageMatrix missing attachment file", () => {
  const notice = "[File not found. Send a working link or attach the file directly.]";

  function missingFile(status = 404) {
    const error = new MediaFetchError("http_error", "missing", { status });
    loadOutboundMediaFromUrlMock.mockRejectedValueOnce(error);
    return { error, mediaUrl: "https://example.org/missing.pdf" };
  }

  it("sends the text with a notice and reports partial delivery on attachment 404", async () => {
    const { error: fetchError, mediaUrl } = missingFile();
    const error = await send("Answer", { mediaUrl, replyToId: "$reply" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      cause: expect.any(MatrixMissingAttachmentError),
      sentBeforeError: true,
      deliveryResult: { messageIds: ["evt1"] },
    });
    expect((error as { cause: Error }).cause.cause).toBe(fetchError);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sentContent()).toMatchObject({
      body: `Answer\n\n${notice}`,
      "m.relates_to": { "m.in_reply_to": { event_id: "$reply" } },
    });
  });

  it("keeps a captioned queued missing file on raw 404 without a notice", async () => {
    const { error, mediaUrl } = missingFile();
    await expect(send("Answer", { mediaUrl, queuedDelivery: true })).rejects.toBe(error);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("keeps the answer and notice within the chunk limit", async () => {
    resolveTextChunkLimitMock.mockReturnValue(80);
    chunkMarkdownTextWithModeMock.mockImplementation(splitTextAtLimit);
    const { mediaUrl } = missingFile();
    await expect(send("a".repeat(80), { mediaUrl })).rejects.toMatchObject({
      sentBeforeError: true,
    });
    const bodies = sendMessage.mock.calls.map((_, index) => String(sentContent(index).body));
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies.every((body) => body.length <= 80)).toBe(true);
    expect(bodies.join("")).toContain(notice);
    expect(bodies.at(-1)).toContain(notice);
  });

  it("reconstructs the answer and notice exactly across the chunk boundary", async () => {
    resolveTextChunkLimitMock.mockReturnValue(160);
    chunkMarkdownTextWithModeMock.mockImplementation(splitTextAtLimit);
    const exact = missingFile();
    await expect(send("a".repeat(92), { mediaUrl: exact.mediaUrl })).rejects.toMatchObject({
      sentBeforeError: true,
    });
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(String(sentContent(0).body)).toBe(`${"a".repeat(92)}\n\n${notice}`);

    sendMessage.mockClear();
    const crossing = missingFile();
    await expect(send("a".repeat(100), { mediaUrl: crossing.mediaUrl })).rejects.toMatchObject({
      sentBeforeError: true,
    });
    const bodies = sendMessage.mock.calls.map((_, index) => String(sentContent(index).body));
    expect(bodies.every((body) => body.length <= 160)).toBe(true);
    expect(bodies.join("")).toBe(`${"a".repeat(100)}\n\n${notice}`);
  });

  it("keeps accepted fallback chunks in the receipt when a later chunk fails", async () => {
    resolveTextChunkLimitMock.mockReturnValue(80);
    chunkMarkdownTextWithModeMock.mockImplementation(splitTextAtLimit);
    const failure = new Error("send failed");
    sendMessage.mockResolvedValueOnce("evt1").mockRejectedValueOnce(failure);
    const { mediaUrl } = missingFile();
    await expect(send("a".repeat(160), { mediaUrl })).rejects.toMatchObject({
      code: "CHANNEL_PARTIAL_DELIVERY",
      cause: failure,
      deliveryResult: { messageIds: ["evt1"], visibleReplySent: true },
    });
  });

  it("sends a missing-attachment notice as ordinary text", async () => {
    await expect(send(notice)).resolves.toMatchObject({ messageId: "evt1", content: notice });
    expect(sentContent()).toMatchObject({ body: notice });
  });

  it.each([
    ["", 404],
    ["Answer", 503],
  ] as const)("does not send %j after download status %i", async (text, status) => {
    const { error, mediaUrl } = missingFile(status);
    await expect(send(text, { mediaUrl })).rejects.toBe(error);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

function makeAacTimingFixture(mediaTicks: number, edits: readonly (number | undefined)[]): Buffer {
  const timescale = 48_000;
  function words(...values: number[]) {
    const buffer = Buffer.alloc(values.length * 4);
    values.forEach((value, index) => buffer.writeUInt32BE(value, index * 4));
    return buffer;
  }
  function box(type: string, ...parts: Buffer[]) {
    const payload = Buffer.concat(parts);
    return Buffer.concat([words(payload.length + 8), Buffer.from(type), payload]);
  }
  const movieTicks = Math.max(...edits.map((ticks) => ticks ?? mediaTicks));
  const mvhd = box("mvhd", words(0, 0, 0, timescale, movieTicks), Buffer.alloc(80));
  const tracks = edits.map((ticks, index) => {
    const tkhd = box("tkhd", words(3, 0, 0, index + 1, 0, ticks ?? mediaTicks), Buffer.alloc(60));
    const edts =
      ticks === undefined
        ? Buffer.alloc(0)
        : box("edts", box("elst", words(0, 1, ticks, 448, 0x00010000)));
    const mdhd = box("mdhd", words(0, 0, 0, timescale, mediaTicks, 0));
    const hdlr = box("hdlr", words(0, 0), Buffer.from("soun"), Buffer.alloc(13));
    const mp4a = box("mp4a", words(0, 1, 0, 0, 0x00010010, 0, timescale * 65536));
    const stbl = box("stbl", box("stsd", words(0, 1), mp4a));
    return box("trak", tkhd, edts, box("mdia", mdhd, hdlr, box("minf", stbl)));
  });
  return Buffer.concat([
    box("ftyp", Buffer.from("isom"), words(0), Buffer.from("isom")),
    box("moov", mvhd, ...tracks),
  ]);
}

describe("sendMessageMatrix media", () => {
  it.each([
    { name: "edited AAC audio", mediaTicks: 26_624, edits: [24_000], voice: false, duration: 500 },
    { name: "edited AAC voice", mediaTicks: 26_624, edits: [24_000], voice: true, duration: 500 },
    {
      name: "two AAC tracks",
      mediaTicks: 26_624,
      edits: [24_000, 25_200],
      voice: false,
      duration: 555,
    },
    { name: "unedited AAC", mediaTicks: 14_336, edits: [undefined], voice: false, duration: 299 },
  ])("reports the duration of $name", async ({ mediaTicks, edits, voice, duration }) => {
    const buffer = makeAacTimingFixture(mediaTicks, edits);
    const original = Buffer.from(buffer);
    loadOutboundMediaFromUrlMock.mockResolvedValueOnce({
      buffer,
      fileName: "clip.m4a",
      contentType: "audio/mp4",
      kind: "audio",
    });
    mediaKindFromMimeMock.mockReturnValue("audio");
    await send("", { mediaUrl: "clip.m4a", audioAsVoice: voice });
    expect(uploadContent.mock.calls).toEqual([[original, "audio/mp4", "clip.m4a"]]);
    const content = sentContent();
    expect(content).toMatchObject({ msgtype: "m.audio", info: { duration } });
    expect(content["org.matrix.msc1767.audio"]).toEqual(voice ? { duration } : undefined);
  });

  it.each([false, true])(
    "uses the correct image and thumbnail payload (encrypted=%s)",
    async (encrypted) => {
      if (encrypted) {
        ({ client, sendMessage, uploadContent } = makeEncryptedMediaClient());
      }
      getImageMetadataMock
        .mockResolvedValueOnce({ width: 1600, height: 1200 })
        .mockResolvedValueOnce({ width: 800, height: 600 });
      resizeToJpegMock.mockResolvedValueOnce(Buffer.from("thumb"));
      uploadContent
        .mockResolvedValueOnce("mxc://example/main")
        .mockResolvedValueOnce("mxc://example/thumb");
      const mediaAccess = { localRoots: ["/tmp/openclaw"], workspaceDir: "/tmp/openclaw" };
      await send("    caption @room", {
        cfg: { channels: { matrix: { mediaMaxMb: 0 } } },
        mediaUrl: "chart.png",
        mediaAccess,
        mediaLocalRoots: mediaAccess.localRoots,
      });
      expect(loadOutboundMediaFromUrlMock).toHaveBeenCalledWith(
        "chart.png",
        expect.objectContaining({ mediaAccess, mediaLocalRoots: mediaAccess.localRoots }),
      );
      const content = sentContent();
      const info = requireRecord(content.info, "image info");
      expect(content).toMatchObject({
        msgtype: "m.image",
        filename: "photo.png",
        format: "org.matrix.custom.html",
        body: "    caption @room",
        formatted_body: "<pre><code>caption @room\n</code></pre>",
      });
      expect(content["m.mentions"]).toEqual({});
      expect(loadOutboundMediaFromUrlMock.mock.calls[0]?.[1].maxBytes).toBeUndefined();
      expect(info).toMatchObject({ size: 5, mimetype: "image/png", w: 1600, h: 1200 });
      expect(info.thumbnail_info).toEqual({ w: 800, h: 600, mimetype: "image/jpeg", size: 5 });
      if (encrypted) {
        expect(client.crypto?.encryptMedia).toHaveBeenCalledTimes(2);
        expect(uploadContent.mock.calls).toEqual([
          [Buffer.from("encrypted"), "application/octet-stream"],
          [Buffer.from("encrypted"), "application/octet-stream"],
        ]);
        expect(content.url).toBeUndefined();
        expect(content.file).toMatchObject({ url: "mxc://example/main" });
        expect(info.thumbnail_url).toBeUndefined();
        expect(info.thumbnail_file).toMatchObject({ url: "mxc://example/thumb" });
      } else {
        expect(uploadContent.mock.calls).toEqual([
          [Buffer.from("media"), "image/png", "photo.png"],
          [Buffer.from("thumb"), "image/jpeg", "thumbnail.jpg"],
        ]);
        expect(content.url).toBe("mxc://example/main");
        expect(info.thumbnail_url).toBe("mxc://example/thumb");
        expect(info.thumbnail_file).toBeUndefined();
      }
    },
  );

  it.each([
    ["IDAT", false],
    ["acTL", undefined],
  ])("claims a still PNG only when %s comes first (#195814)", async (chunk, expected) => {
    const buffer = Buffer.from(`\x89PNG\r\n\x1a\n\0\0\0\0${chunk}crc.`, "latin1");
    const media = { buffer, contentType: "image/png", kind: "image" };
    loadOutboundMediaFromUrlMock.mockResolvedValueOnce(media);
    getImageMetadataMock.mockResolvedValueOnce({ width: 640, height: 480 });
    await send("", { mediaUrl: "chart.png" });
    const info = requireRecord(sentContent().info, "image info");
    expect(info["org.matrix.msc4230.is_animated"]).toBe(expected);
  });

  it("rejects mixed attachments when a room becomes encrypted while an image is resized", async () => {
    const preparation = vi.spyOn(client, "prepareRoomForMessageSend");
    const failure = new Error("assembled media rejected");
    const onPlatformSendDispatch = vi.fn();
    (client as { crypto?: object }).crypto = {
      encryptMedia: vi.fn().mockResolvedValue(createEncryptedMediaPayload()),
    };
    getImageMetadataMock
      .mockResolvedValueOnce({ width: 1600, height: 1200 })
      .mockResolvedValueOnce({ width: 800, height: 600 });
    resizeToJpegMock.mockImplementationOnce(async () => {
      preparation.mockResolvedValueOnce("m.room.encrypted").mockRejectedValueOnce(failure);
      return Buffer.from("secret thumbnail");
    });

    await expect(
      send("caption", { mediaUrl: "file:///tmp/photo.png", onPlatformSendDispatch }),
    ).rejects.toBe(failure);
    expect(preparation).toHaveBeenLastCalledWith(
      "!room:example",
      expect.objectContaining({
        msgtype: "m.image",
        url: "mxc://example/file",
        info: expect.objectContaining({
          thumbnail_file: expect.objectContaining({ url: "mxc://example/file" }),
        }),
      }),
    );

    expect(uploadContent.mock.calls).toEqual([
      [Buffer.from("media"), "image/png", "photo.png"],
      [Buffer.from("encrypted"), "application/octet-stream"],
    ]);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(onPlatformSendDispatch).not.toHaveBeenCalled();
  });

  it("uses explicit cfg for media sends instead of runtime loadConfig fallbacks", async () => {
    const explicitCfg = { channels: { matrix: { accounts: { ops: { mediaMaxMb: 1 } } } } };
    loadConfigMock.mockImplementation(() => {
      throw new Error("sendMessageMatrix should not reload runtime config when cfg is provided");
    });

    await send("caption", {
      cfg: explicitCfg,
      accountId: "ops",
      mediaUrl: "file:///tmp/photo.png",
    });

    expect(loadConfigMock).not.toHaveBeenCalled();
    expect(mockCallArg(loadOutboundMediaFromUrlMock, "loadOutboundMediaFromUrl", 0)).toBe(
      "file:///tmp/photo.png",
    );
    const mediaOptions = requireRecord(
      mockCallArg(loadOutboundMediaFromUrlMock, "loadOutboundMediaFromUrl", 1),
      "media options",
    );
    expect(mediaOptions.maxBytes).toBe(1024 * 1024);
    expect(mediaOptions.mediaLocalRoots).toBeUndefined();
    expect(resolveTextChunkLimitMock).toHaveBeenCalledWith(explicitCfg, "matrix", "ops");
  });
});

describe("sendMessageMatrix mentions", () => {
  it("does not emit mentions from fallback filenames when there is no caption", async () => {
    loadOutboundMediaFromUrlMock.mockResolvedValue({
      buffer: Buffer.from("media"),
      fileName: "@room.png",
      contentType: "image/png",
      kind: "image",
    });

    await send("", { mediaUrl: "file:///tmp/room.png" });

    expect(sentContent().body).toBe("@room.png");
    expect(sentContent()["m.mentions"]).toEqual({});
    expect(sentContent().formatted_body).toBeUndefined();
  });
});

describe("sendMessageMatrix threads", () => {
  it("preserves an explicit reply target inside its thread", async () => {
    await send("hello thread", { threadId: "$thread", replyToId: "$reply" });

    const content = sentContent();

    expect(content["m.relates_to"]).toEqual({
      rel_type: "m.thread",
      event_id: "$thread",
      "m.in_reply_to": { event_id: "$reply" },
    });
  });

  it.each([
    ["reply", { replyToId: "4f1c2d3e-0000-4000-8000-00000000abcd" }],
    ["thread", { threadId: "4f1c2d3e-0000-4000-8000-00000000abcd", replyToId: "$" }],
  ])("sends no relation for a %s target that is not a Matrix event", async (_kind, opts) => {
    const result = await send("check-in", opts);

    expect(sentContent()).not.toHaveProperty("m.relates_to");
    expect(result.receipt).not.toHaveProperty("threadId");
    expect(result.receipt).not.toHaveProperty("replyToId");
  });

  it("keeps the real thread when its reply target is not a Matrix event", async () => {
    await send("hello thread", { threadId: " $thread ", replyToId: "msg-1" });

    expect(sentContent()["m.relates_to"]).toEqual({ rel_type: "m.thread", event_id: "$thread" });
  });

  it("returns ordered receipts with extra content only on the first chunk", async () => {
    sendMessage
      .mockReset()
      .mockResolvedValueOnce("$m1")
      .mockResolvedValueOnce("$m2")
      .mockResolvedValueOnce("$m3");
    resolveTextChunkLimitMock.mockReturnValue(6);
    chunkMarkdownTextWithModeMock.mockImplementation((text: string) => text.split("|"));

    const result = await send("first|second|third", {
      extraContent: { "com.openclaw.approval": { id: "req-1" } },
    });

    expect(result).toMatchObject({
      roomId: "!room:example",
      primaryMessageId: "$m1",
      messageId: "$m3",
      content: "first\nsecond\nthird",
      receipt: {
        primaryPlatformMessageId: "$m1",
        platformMessageIds: ["$m1", "$m2", "$m3"],
        parts: [
          { platformMessageId: "$m1", kind: "text" },
          { platformMessageId: "$m2", kind: "text" },
          { platformMessageId: "$m3", kind: "text" },
        ],
      },
    });
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sentContent(0).body).toBe("first");
    expect(sentContent(0)["com.openclaw.approval"]).toEqual({ id: "req-1" });
    expect(sentContent(1).body).toBe("second");
    expect(sentContent(1)).not.toHaveProperty("com.openclaw.approval");
    expect(sentContent(2).body).toBe("third");
    expect(sentContent(2)).not.toHaveProperty("com.openclaw.approval");
  });
});

describe("sendSingleTextMessageMatrix", () => {
  it("rejects single-event sends when rendered text exceeds the Matrix limit", async () => {
    resolveTextChunkLimitMock.mockReturnValue(5);

    await expect(
      sendSingleTextMessageMatrix("room:!room:example", "123456", {
        client,
        cfg: {},
      }),
    ).rejects.toThrow("Matrix single-message text exceeds limit");

    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("supports retained partial draft sends and edits without a Matrix runtime", async () => {
    const [tableRuntime, chunkRuntime] = await Promise.all([
      vi.importActual<typeof TableRuntime>("openclaw/plugin-sdk/markdown-table-runtime"),
      vi.importActual<typeof ChunkRuntime>("openclaw/plugin-sdk/reply-chunking"),
    ]);
    resolveMarkdownTableModeMock.mockImplementation(tableRuntime.resolveMarkdownTableMode);
    resolveTextChunkLimitMock.mockImplementation(chunkRuntime.resolveTextChunkLimit);
    const cfg: CoreConfig = {
      channels: {
        matrix: {
          textChunkLimit: 8,
          accounts: { retained: { textChunkLimit: 256 } },
        },
      },
    };
    const runtimeStore = createPluginRuntimeStore<PluginRuntime>({
      pluginId: "matrix",
      errorMessage: "Matrix runtime not initialized",
    });
    const previousRuntime = getMatrixRuntime();
    vi.useFakeTimers();
    const stream = createMatrixDraftStream({
      roomId: "!room:example",
      threadId: "$thread",
      client,
      cfg,
      accountId: "retained",
    });
    try {
      runtimeStore.clearRuntime();
      expect(() => getMatrixRuntime()).toThrow("Matrix runtime not initialized");
      getEvent.mockResolvedValue({
        content: { "m.relates_to": { rel_type: "m.thread", event_id: "$thread" } },
      });
      stream.update(
        "Working...\n- `read matrix-progress-@room-@alice:example.org-!room:example.org.txt failed`",
      );
      await stream.flush();

      const content = sentContent();
      expect(content.msgtype).toBe("m.text");
      expect(content["m.mentions"]).toEqual({});
      expect(content["org.matrix.msc4357.live"]).toEqual({});
      expect(content.formatted_body).toContain(
        "<code>read matrix-progress-@room-@alice:example.org-!room:example.org.txt failed</code>",
      );
      expect(content.formatted_body).not.toContain("matrix.to");
      expect(content["m.relates_to"]).toMatchObject({ rel_type: "m.thread", event_id: "$thread" });

      const editedText = "Still working in the retained account";
      stream.update(editedText);
      await stream.flush();
      expect(sendMessage.mock.calls.map(([roomId]) => roomId)).toEqual([
        "!room:example",
        "!room:example",
      ]);
      expect(newContent(sentContent(1)).body).toBe(editedText);
      expect(sentContent(1)["m.relates_to"]).toEqual({ rel_type: "m.replace", event_id: "evt1" });
      expect(newContent(sentContent(1))).not.toHaveProperty("m.relates_to");

      stream.update("x".repeat(257));
      await stream.flush();
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(stream.mustDeliverFinalNormally()).toBe(true);
    } finally {
      try {
        await stream.discardPending();
      } finally {
        runtimeStore.setRuntime(previousRuntime);
        vi.useRealTimers();
      }
    }
  });
});

describe("editMessageMatrix mentions", () => {
  it("notifies only new mentions across successive edits", async () => {
    const original = createBundledReplacementEvent("$original", {
      content: { body: "Hello @alice:example.org", "m.mentions": {} },
    });
    delete original.unsigned;
    getEvent.mockImplementation(async () => ({
      ...original,
      unsigned: undefined,
    }));
    getRelations.mockImplementation(async () => ({
      events: original.unsigned?.["m.relations"]?.["m.replace"]
        ? [original.unsigned["m.relations"]["m.replace"]]
        : [],
      nextBatch: null,
    }));
    const alice = { user_ids: ["@alice:example.org"] };
    const everyone = { room: true, user_ids: ["@alice:example.org", "@bob:example.org"] };
    const revisions = [
      { text: "Hello @alice:example.org", mentions: alice, notify: alice },
      { text: "Hello again @alice:example.org", mentions: alice, notify: {} },
      {
        text: "@room Hello @alice:example.org and @bob:example.org",
        mentions: everyone,
        notify: { room: true, user_ids: ["@bob:example.org"] },
      },
      {
        text: "@room Hello again @alice:example.org and @bob:example.org",
        mentions: everyone,
        notify: {},
      },
      { text: "Hello", mentions: {}, notify: {} },
      { text: "Hello @alice:example.org", mentions: alice, notify: alice },
    ];
    for (const [index, revision] of revisions.entries()) {
      await edit(revision.text);
      const content = sentContent(index);
      expect(content["m.mentions"], `revision ${index} notifications`).toEqual(revision.notify);
      expect(newContent(content)["m.mentions"]).toEqual(revision.mentions);
      original.unsigned = {
        "m.relations": {
          "m.replace": { ...original, unsigned: undefined, event_id: `$edit-${index}`, content },
        },
      };
    }
  });

  it("selects the latest valid edit across pages by timestamp and event ID", async () => {
    const original = createBundledReplacementEvent("$original");
    delete original.unsigned;
    getEvent.mockResolvedValue(original);
    const replacement = (eventId: string, timestamp: number, userIds: string[]) => ({
      ...original,
      event_id: eventId,
      origin_server_ts: timestamp,
      content: {
        "m.new_content": { body: "edited", "m.mentions": { user_ids: userIds } },
        "m.relates_to": { rel_type: "m.replace", event_id: original.event_id },
      },
    });
    const unreadable = (
      eventId: string,
      timestamp: number,
      relation = { rel_type: "m.replace", event_id: original.event_id },
    ) =>
      matrixEventToRaw(
        createMatrixTestDecryptionFailure(
          new MatrixEvent({
            sender: original.sender,
            event_id: eventId,
            origin_server_ts: timestamp,
            type: "m.room.encrypted",
            content: { "m.relates_to": relation },
          }),
        ),
      );
    getRelations
      .mockResolvedValueOnce({
        events: [replacement("$a", 300, ["@bob:example.org"])],
        nextBatch: "second",
      })
      .mockResolvedValueOnce({ events: [], nextBatch: "third" })
      .mockResolvedValueOnce({
        events: [
          unreadable("$older", 200),
          unreadable("$wrong-target", 500, { rel_type: "m.replace", event_id: "$other" }),
          unreadable("$wrong-relation", 500, { rel_type: "m.thread", event_id: "$original" }),
          {
            ...replacement("$redacted", 500, ["@bob:example.org"]),
            unsigned: { redacted_because: {} },
          },
          { ...replacement("$other", 500, ["@bob:example.org"]), sender: "@other:example.org" },
          { ...replacement("$wrong-type", 500, ["@bob:example.org"]), type: "m.room.notice" },
          replacement("$z", 300, ["@alice:example.org"]),
        ],
        nextBatch: null,
      });
    await edit("Hi @alice:example.org and @bob:example.org");
    expect(sentContent()["m.mentions"]).toEqual({ user_ids: ["@bob:example.org"] });
    expect(getRelations).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])("rejects the latest unreadable edit (pending=%s)", async (pending) => {
    const original = createBundledReplacementEvent("$original");
    delete original.unsigned;
    getEvent.mockResolvedValue(original);
    let encrypted = new MatrixEvent({
      event_id: "$unreadable",
      sender: original.sender,
      origin_server_ts: 300,
      type: "m.room.encrypted",
      content: { "m.relates_to": { rel_type: "m.replace", event_id: original.event_id } },
    });
    if (!pending) {
      encrypted = createMatrixTestDecryptionFailure(encrypted);
    }
    getRelations.mockResolvedValue({ events: [matrixEventToRaw(encrypted)], nextBatch: null });
    await expect(edit("Hello @alice:example.org")).rejects.toThrow("not fully decrypted");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each(["failed", "pending"])("does not mutate a %s original", async (mode) => {
    const original = createBundledReplacementEvent("$original");
    delete original.unsigned;
    let encrypted = new MatrixEvent({
      event_id: original.event_id,
      sender: original.sender,
      origin_server_ts: original.origin_server_ts,
      content: original.content,
      type: "m.room.encrypted",
    });
    if (mode === "failed") {
      encrypted = createMatrixTestDecryptionFailure(encrypted);
    }
    getEvent.mockResolvedValue(matrixEventToRaw(encrypted));
    await expect(edit("Hello")).rejects.toThrow("not fully decrypted");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("ignores wire decryptionFailure claims on original and bundled edits", async () => {
    const content = { body: "Hello Alice", "m.mentions": { user_ids: ["@alice:example.org"] } };
    const original = createBundledReplacementEvent("$original", {
      replacementContent: { "m.new_content": content },
    });
    requireRecord(
      original.unsigned?.["m.relations"]?.["m.replace"],
      "replacement",
    ).decryptionFailure = true;
    getEvent.mockResolvedValue({ ...original, decryptionFailure: true });
    await edit("Hello @alice:example.org");
    expect(sentContent()["m.mentions"]).toEqual({});
  });

  it("recovers legacy mentions from the original after a native overlay retires", async () => {
    const original = new MatrixEvent({
      event_id: "$original",
      sender: "@bot:example.org",
      type: "m.room.message",
      origin_server_ts: 1,
      content: { body: "Hello @alice:example.org" },
    });
    const overlay = createMatrixTestDecryptionFailure(
      new MatrixEvent({
        event_id: "$overlay",
        sender: "@bot:example.org",
        type: "m.room.encrypted",
        origin_server_ts: 2,
        content: { "m.relates_to": { rel_type: "m.replace", event_id: "$original" } },
      }),
    );
    original.makeReplaced(overlay);
    expect(original.isDecryptionFailure()).toBe(false);
    expect(original.getContent()).toEqual({});
    getEvent.mockResolvedValue(matrixEventToRaw(original));
    await edit("Hello @alice:example.org");
    expect(sentContent()["m.mentions"]).toEqual({});
  });

  it.each(["repeated", "unbounded"])(
    "does not send when relation pagination is %s",
    async (mode) => {
      const original = createBundledReplacementEvent("$original");
      delete original.unsigned;
      getEvent.mockResolvedValue(original);
      let page = 0;
      getRelations.mockImplementation(async () => ({
        events: [],
        nextBatch: mode === "repeated" ? "same" : String(++page),
      }));
      await expect(edit("Hi @alice:example.org")).rejects.toThrow(
        "history could not be fully read",
      );
      expect(sendMessage).not.toHaveBeenCalled();
      expect(getRelations.mock.calls.length).toBeLessThanOrEqual(100);
    },
  );

  it("does not suppress mentions using a redacted original", async () => {
    getEvent.mockResolvedValue(
      createBundledReplacementEvent("$original", {
        redacted: true,
        content: {},
        replacementContent: {
          "m.new_content": {
            body: "Hi @bob:example.org",
            "m.mentions": { user_ids: ["@bob:example.org"] },
          },
        },
      }),
    );
    await edit("Hello @bob:example.org");
    expect(sentContent()["m.mentions"]).toEqual({ user_ids: ["@bob:example.org"] });
  });

  it("supports quiet draft preview edits that mention nobody and skip history reads", async () => {
    getEvent.mockRejectedValue(new Error("Matrix history unavailable"));

    await edit("@room hi @alice:example.org", { msgtype: "m.notice", includeMentions: false });

    expect(getEvent).not.toHaveBeenCalled();
    const content = sentContent();
    expect(content.msgtype).toBe("m.notice");
    expect(newContent(content).msgtype).toBe("m.notice");
    expect(content["m.mentions"]).toEqual({});
    expect(newContent(content)["m.mentions"]).toEqual({});
    expect(sentContent().formatted_body).not.toContain("matrix.to");
    expect(newContent(content).formatted_body).not.toContain("matrix.to");
  });

  it("rejects thread edits when the original event is not already in that thread", async () => {
    getEvent.mockResolvedValue({
      content: {
        body: "before",
        msgtype: "m.text",
      },
    });

    await expect(edit("done", { threadId: "$thread" })).rejects.toThrow(
      "cannot add or change the original event thread relation",
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe("sendPollMatrix mentions", () => {
  it("sends an MSC3381 poll with fallback mentions", async () => {
    await sendPollMatrix(
      "room:!room:example",
      { question: "@room lunch with @alice:example.org?", options: ["yes", "no"] },
      {
        client,
        cfg: {},
      },
    );

    expect(mockCallArg(sendEvent, "sendEvent", 0)).toBe("!room:example");
    expect(mockCallArg(sendEvent, "sendEvent", 1)).toBe("org.matrix.msc3381.poll.start");
    const content = requireRecord(mockCallArg(sendEvent, "sendEvent", 2), "poll start content");
    expect(content["m.mentions"]).toEqual({ room: true, user_ids: ["@alice:example.org"] });
  });
});

describe("sendTypingMatrix", () => {
  it("passes account config through when resolving the typing client", async () => {
    const cfg = { channels: { matrix: {} } } as unknown as import("../types.js").CoreConfig;
    const setTyping = vi.fn().mockResolvedValue(undefined);
    const typingClient = { setTyping } as unknown as import("./sdk.js").MatrixClient;
    withResolvedRuntimeMatrixClientMock.mockImplementation(
      async (
        opts: Record<string, unknown>,
        run: (resolved: import("./sdk.js").MatrixClient) => Promise<void>,
      ) => {
        expect(opts.cfg).toBe(cfg);
        expect(opts).toMatchObject({ accountId: "work", timeoutMs: 12_345, readiness: "none" });
        return await run(typingClient);
      },
    );

    await sendTypingMatrix("room:!room:example", true, {
      cfg,
      accountId: "work",
      timeoutMs: 12_345,
    });

    expect(setTyping).toHaveBeenCalledWith("!room:example", true, 12_345);
  });
});
