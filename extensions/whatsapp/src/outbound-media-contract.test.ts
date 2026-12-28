import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  transcodeWhatsAppGifToMp4: vi.fn(),
}));

vi.mock("./gif-transcode.js", () => ({
  transcodeWhatsAppGifToMp4: hoisted.transcodeWhatsAppGifToMp4,
  WhatsAppGifConversionError: class WhatsAppGifConversionError extends Error {
    constructor(message: string, options?: { cause?: unknown }) {
      super(message, options);
      this.name = "WhatsAppGifConversionError";
    }
  },
  WhatsAppGifTooLargeError: class WhatsAppGifTooLargeError extends Error {
    outputBytes: number;
    maxBytes: number;
    constructor(outputBytes: number, maxBytes: number) {
      super(
        `Converting this GIF to MP4 for WhatsApp produced ${outputBytes} bytes, which exceeds the configured WhatsApp media cap of ${maxBytes} bytes.`,
      );
      this.name = "WhatsAppGifTooLargeError";
      this.outputBytes = outputBytes;
      this.maxBytes = maxBytes;
    }
  },
}));

import { prepareWhatsAppOutboundMedia } from "./outbound-media-contract.js";

const GIF = Buffer.from("GIF89a-source");
const MP4 = Buffer.from("mp4-output");

describe("prepareWhatsAppOutboundMedia GIF handling", () => {
  beforeEach(() => {
    hoisted.transcodeWhatsAppGifToMp4.mockReset().mockResolvedValue(MP4);
  });

  it("converts an inline GIF to an MP4 video with gifPlayback", async () => {
    const media = await prepareWhatsAppOutboundMedia(
      { buffer: GIF, contentType: "image/gif", kind: "image", fileName: "anim.gif" },
      "https://example.com/anim.gif",
    );
    expect(hoisted.transcodeWhatsAppGifToMp4).toHaveBeenCalledWith({
      gifBuffer: GIF,
      maxOutputBytes: undefined,
    });
    expect(media).toEqual({
      buffer: MP4,
      kind: "video",
      mimetype: "video/mp4",
      gifPlayback: true,
    });
  });

  it("converts a GIF identified only by file name", async () => {
    const media = await prepareWhatsAppOutboundMedia(
      { buffer: GIF, fileName: "anim.gif" },
      undefined,
    );
    expect(media.kind).toBe("video");
    expect(media.mimetype).toBe("video/mp4");
    expect(media.gifPlayback).toBe(true);
  });

  it("surfaces an actionable error when GIF conversion fails", async () => {
    hoisted.transcodeWhatsAppGifToMp4.mockRejectedValueOnce(
      new Error("ffmpeg not found in trusted system directories"),
    );
    await expect(
      prepareWhatsAppOutboundMedia({ buffer: GIF, contentType: "image/gif", kind: "image" }),
    ).rejects.toThrow(/WhatsApp.*GIF.*MP4.*ffmpeg not found/s);
  });

  it("passes the media cap to the transcoder and propagates oversized results", async () => {
    const { WhatsAppGifTooLargeError } = await import("./gif-transcode.js");
    hoisted.transcodeWhatsAppGifToMp4.mockRejectedValueOnce(new WhatsAppGifTooLargeError(100, 50));
    await expect(
      prepareWhatsAppOutboundMedia(
        { buffer: GIF, contentType: "image/gif", kind: "image" },
        undefined,
        {
          maxBytes: 50,
        },
      ),
    ).rejects.toBeInstanceOf(WhatsAppGifTooLargeError);
    expect(hoisted.transcodeWhatsAppGifToMp4).toHaveBeenCalledWith({
      gifBuffer: GIF,
      maxOutputBytes: 50,
    });
  });

  it("leaves non-GIF images unchanged", async () => {
    const png = Buffer.from("png-bytes");
    const media = await prepareWhatsAppOutboundMedia({
      buffer: png,
      contentType: "image/png",
      kind: "image",
    });
    expect(hoisted.transcodeWhatsAppGifToMp4).not.toHaveBeenCalled();
    expect(media).toEqual({ buffer: png, kind: "image", mimetype: "image/png" });
  });

  it("keeps forceDocument GIFs as documents", async () => {
    const media = await prepareWhatsAppOutboundMedia(
      { buffer: GIF, contentType: "image/gif", kind: "image", fileName: "anim.gif" },
      "https://example.com/anim.gif",
      { forceDocument: true },
    );
    expect(hoisted.transcodeWhatsAppGifToMp4).not.toHaveBeenCalled();
    expect(media).toEqual({
      buffer: GIF,
      kind: "document",
      mimetype: "image/gif",
      fileName: "anim.gif",
    });
  });

  it("keeps document-kind GIF payloads as documents", async () => {
    const media = await prepareWhatsAppOutboundMedia({
      buffer: GIF,
      contentType: "image/gif",
      kind: "document",
      fileName: "anim.gif",
    });
    expect(hoisted.transcodeWhatsAppGifToMp4).not.toHaveBeenCalled();
    expect(media.kind).toBe("document");
    expect(media.mimetype).toBe("image/gif");
  });
});
