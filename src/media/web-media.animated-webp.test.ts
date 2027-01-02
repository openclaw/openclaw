import { describe, expect, it } from "vitest";
import { ImageOptimizationLimitError } from "./image-optimization-error.js";
import { loadWebMedia, optimizeImageBufferForWebMedia } from "./web-media.js";

const ANIMATED_WEBP_BUFFER = Buffer.from(
  "UklGRuQAAABXRUJQVlA4WAoAAAACAAAAFwAAFwAAQU5JTQYAAAD/////AABBTk1GWAAAAAAAAAAAABcAABcAAFAAAAJWUDggQAAAAHADAJ0BKhgAGAA+bTSWR6QjIiEoCACADYllAMougH4AAEGUEAD+8JtD/8guWF1yNf/yA/5Af8gP/499jCgwAABBTk1GWAAAAAAAAAAAABcAABcAAHgAAABWUDggQAAAAFQDAJ0BKhgAGAA+bTKWR4KAgAAA2JZQC/ZoB+AH4AAETfZgAP7lhz/9rQHBqv8z//998KI7df5tQBnBY0gAAAA=",
  "base64",
);

describe("animated WebP delivery", () => {
  it("preserves animated WebP frames above the preferred size without a MIME hint", async () => {
    const result = await optimizeImageBufferForWebMedia({
      buffer: ANIMATED_WEBP_BUFFER,
      fileName: "animated.webp",
      maxBytes: 1024,
      imageCompression: { models: [{ preferredSidePx: 12 }] },
    });
    expect(result).toMatchObject({
      contentType: "image/webp",
      kind: "image",
      fileName: "animated.webp",
    });
    expect(result.buffer.equals(ANIMATED_WEBP_BUFFER)).toBe(true);
  });

  it.each([
    { limits: { maxPixels: 144 }, constraint: "pixel" },
    { limits: undefined, constraint: "byte" },
  ] as const)(
    "rejects animated WebP hard $constraint limits through the local loader",
    async ({ limits, constraint }) => {
      let buffer = ANIMATED_WEBP_BUFFER;
      if (constraint === "byte") {
        const repeatedFrame = buffer.subarray(44, 140);
        buffer = Buffer.concat([buffer, ...Array.from({ length: 12 }, () => repeatedFrame)]);
        buffer.writeUInt32LE(buffer.length - 8, 4);
      }
      const result = loadWebMedia("/virtual/animated.webp", {
        maxBytes: 1024,
        sandboxValidated: true,
        readFile: async () => buffer,
        ...(limits ? { imageCompression: { models: [limits] } } : {}),
      });
      if (constraint === "byte") {
        await expect(result).rejects.toMatchObject({
          name: "ImageOptimizationLimitError",
          maxBytes: 1024,
        });
      } else {
        await expect(result).rejects.toThrow(/dimensions exceed model image limits/i);
      }
    },
  );
});

const ANIMATED_GIF_BUFFER = Buffer.from(
  "47494638396102000100800000000000ffffff21f904000a0000002c0000000002000100000202440a0021f904000a0000002c00000000020001000002020c0a003b",
  "hex",
);

describe("animated GIF delivery", () => {
  it.each([undefined, "IMAGE/GIF; charset=binary", "image/png", "application/octet-stream"])(
    "preserves GIF frames declared as %s",
    async (contentType) => {
      const result = await optimizeImageBufferForWebMedia({
        buffer: ANIMATED_GIF_BUFFER,
        contentType,
        fileName: "dance.png",
        imageCompression: { models: [{ preferredSidePx: 1 }] },
      });
      expect(result).toMatchObject({ contentType: "image/gif", fileName: "dance.gif" });
      expect(result.buffer.equals(ANIMATED_GIF_BUFFER)).toBe(true);
    },
  );

  it("applies the GIF byte limit to a GIF declared as PNG", async () => {
    const maxBytes = ANIMATED_GIF_BUFFER.length - 1;
    const result = optimizeImageBufferForWebMedia({
      buffer: ANIMATED_GIF_BUFFER,
      contentType: "image/png",
      maxBytes,
    });
    await expect(result).rejects.toBeInstanceOf(ImageOptimizationLimitError);
    await expect(result).rejects.toMatchObject({
      maxBytes,
      message: expect.stringMatching(/^GIF exceeds /),
    });
  });

  it("applies GIF dimension limits to a GIF declared as PNG", async () => {
    await expect(
      optimizeImageBufferForWebMedia({
        buffer: ANIMATED_GIF_BUFFER,
        contentType: "image/png",
        imageCompression: { models: [{ maxPixels: 1 }] },
      }),
    ).rejects.toThrow(/dimensions exceed model image limits/i);
  });

  it.each([0, 5])(
    "does not treat a high-bit byte at signature offset %i as GIF",
    async (offset) => {
      const corrupt = Buffer.from(ANIMATED_GIF_BUFFER);
      corrupt[offset] = (corrupt[offset] ?? 0) | 0x80;
      const contentType = await optimizeImageBufferForWebMedia({
        buffer: corrupt,
        contentType: "image/png",
      }).then(
        (result) => result.contentType,
        () => "rejected",
      );
      expect(contentType).not.toBe("image/gif");
    },
  );
});
