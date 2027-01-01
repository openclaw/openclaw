import { PassThrough, Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  mockExtractMessageContent,
  mockGetContentType,
  mockNormalizeMessageContent,
} from "../../../../test/mocks/baileys.js";
import { downloadInboundMedia, downloadQuotedInboundMedia } from "./media.js";
type MockMessageInput = Parameters<typeof mockNormalizeMessageContent>[0];

const { downloadMediaMessage, saveMediaStream } = vi.hoisted(() => ({
  downloadMediaMessage: vi.fn(),
  saveMediaStream: vi.fn(),
}));

vi.mock("baileys", () => ({
  DisconnectReason: { loggedOut: 401 },
  extractMessageContent: (msg: MockMessageInput) => mockExtractMessageContent(msg),
  getContentType: (msg: MockMessageInput) => mockGetContentType(msg),
  normalizeMessageContent: (msg: MockMessageInput) => mockNormalizeMessageContent(msg),
  downloadMediaMessage,
}));

// mock-isolation: Exercise inbound media streams without writing to the real media store.
vi.mock("openclaw/plugin-sdk/media-store", () => ({ saveMediaStream }));

const mockSock = {
  updateMediaMessage: vi.fn(),
  logger: { child: () => ({}) },
  user: {
    id: "15559876543:7@s.whatsapp.net",
    lid: "277038292303944@lid",
    phoneNumber: "15559876543@s.whatsapp.net",
  },
};
const SAVED = { id: "saved-media", path: "/tmp/saved-media", size: 15 };
const IMAGE = { imageMessage: { mimetype: "image/jpeg" } };

function download(
  message: Record<string, unknown>,
  maxBytes?: number,
  timeoutMs?: number,
  signal?: AbortSignal,
) {
  return downloadInboundMedia(
    { message } as never,
    mockSock as never,
    maxBytes,
    undefined,
    timeoutMs === undefined
      ? undefined
      : { timeouts: { "plugin.whatsapp.inbound-media-download": timeoutMs } },
    signal,
  );
}

function trackOutcome(promise: Promise<unknown>) {
  const outcome: { error?: string; saved?: boolean } = {};
  promise.then(
    () => {
      outcome.saved = true;
    },
    (error: unknown) => {
      outcome.error = error instanceof Error ? error.name : String(error);
    },
  );
  return outcome;
}

describe("downloadInboundMedia", () => {
  beforeEach(() => {
    downloadMediaMessage.mockReset().mockImplementation(() => Readable.from([Buffer.alloc(15)]));
    saveMediaStream.mockReset();
    saveMediaStream.mockImplementation(async (_stream, contentType) => ({ ...SAVED, contentType }));
  });

  it("returns undefined for messages without media", async () => {
    expect(await download({ conversation: "hello" })).toBeUndefined();
  });

  it.each([
    [{ audioMessage: {} }, "audio/ogg; codecs=opus"],
    [{ imageMessage: {} }, "image/jpeg"],
    [{ videoMessage: {} }, "video/mp4"],
    [{ ptvMessage: {} }, "video/mp4"],
    [{ stickerMessage: {} }, "image/webp"],
  ] as const)("downloads %j with MIME %s", async (message, mimetype) => {
    expect(await download(message)).toEqual({
      saved: { ...SAVED, contentType: mimetype },
      mimetype,
      fileName: undefined,
    });
  });

  it("forwards streams and the configured cap, propagating store rejection", async () => {
    const stream = Readable.from([Buffer.alloc(4), Buffer.alloc(4)]);
    const error = new Error("Media exceeds limit");
    downloadMediaMessage.mockReturnValueOnce(stream);
    saveMediaStream.mockRejectedValueOnce(error);
    await expect(download(IMAGE, 7)).rejects.toBe(error);
    expect(downloadMediaMessage.mock.calls[0]?.[1]).toBe("stream");
    expect(saveMediaStream).toHaveBeenCalledWith(
      stream,
      "image/jpeg",
      "inbound",
      7,
      undefined,
      undefined,
      { assertCommitAllowed: expect.any(Function) },
    );
  });

  describe("download deadline", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      return () => vi.useRealTimers();
    });

    it.each([
      [undefined, 240_000],
      [71, 71],
      [270_000, 270_000],
    ] as const)(
      "stops a stalled download with setting %s after %i ms",
      async (setting, expectedMs) => {
        const stream = new PassThrough();
        stream.write(Buffer.alloc(1));
        downloadMediaMessage.mockResolvedValueOnce(stream);
        saveMediaStream.mockImplementationOnce(async (source: AsyncIterable<unknown>) => {
          // Drain like the media store does.
          for await (const chunk of source) {
            expect(chunk).toBeInstanceOf(Buffer);
          }
          return SAVED;
        });

        const outcome = trackOutcome(download(IMAGE, undefined, setting));
        await vi.advanceTimersByTimeAsync(expectedMs - 1);
        expect(outcome).toEqual({});
        expect(stream.destroyed).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toEqual({ error: "TimeoutError" });
        expect(stream.destroyed).toBe(true);
      },
    );

    it("does not request media for an already cancelled claim", async () => {
      const reason = new Error("claim retired");
      await expect(download(IMAGE, undefined, undefined, AbortSignal.abort(reason))).rejects.toBe(
        reason,
      );
      expect(downloadMediaMessage).not.toHaveBeenCalled();
      expect(saveMediaStream).not.toHaveBeenCalled();
    });

    it.each(["abort", "timeout"])("prevents a late media commit after %s", async (first) => {
      const controller = new AbortController();
      const stream = new PassThrough();
      const release = Promise.withResolvers<void>();
      const committed = vi.fn();
      downloadMediaMessage.mockResolvedValueOnce(stream);
      saveMediaStream.mockImplementationOnce(
        async (
          ...args: Parameters<typeof import("openclaw/plugin-sdk/media-store").saveMediaStream>
        ) => {
          await release.promise;
          args[6]?.assertCommitAllowed?.();
          committed();
          return SAVED;
        },
      );
      const outcome = trackOutcome(download(IMAGE, undefined, 500, controller.signal));
      await vi.advanceTimersByTimeAsync(first === "abort" ? 499 : 500);
      expect(saveMediaStream).toHaveBeenCalledOnce();
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      release.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toEqual({ error: first === "abort" ? "AbortError" : "TimeoutError" });
      expect(stream.destroyed).toBe(true);
      expect(committed).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("discards a stream that only arrives after the deadline", async () => {
      const stream = new PassThrough();
      let respond!: (value: PassThrough) => void;
      downloadMediaMessage.mockReturnValueOnce(
        new Promise((resolve) => {
          respond = resolve;
        }),
      );

      const outcome = trackOutcome(download(IMAGE));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(outcome).toEqual({ error: "TimeoutError" });

      respond(stream);
      await vi.advanceTimersByTimeAsync(0);
      expect(stream.destroyed).toBe(true);
      expect(saveMediaStream).not.toHaveBeenCalled();
    });
  });

  it.each([
    { name: "the bot's LID identity", participant: "277038292303944@lid", expectedFromMe: true },
    { name: "another sender", participant: "15550000000@s.whatsapp.net", expectedFromMe: false },
  ])("preserves quoted media authorship for $name", async ({ participant, expectedFromMe }) => {
    const contextInfo = { stanzaId: "quoted-image", participant, quotedMessage: IMAGE };
    await downloadQuotedInboundMedia(
      {
        key: { remoteJid: "120363000000000000@g.us", id: "reply-1", fromMe: false },
        message: { extendedTextMessage: { text: "inspect this", contextInfo } },
      } as never,
      mockSock as never,
    );

    expect(downloadMediaMessage.mock.calls[0]?.[0]).toMatchObject({
      key: { fromMe: expectedFromMe, id: "quoted-image", participant },
    });
  });
});
