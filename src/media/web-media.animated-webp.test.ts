import { describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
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

  it("preserves header-detected GIF bytes and enforces hard limits", async () => {
    const gif = Buffer.from(
      "R0lGODlhGAAYAIAAAP8AAAAA/yH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAGAAYAAACFoSPqcvtD6OctNqLs968+w+G4kiWUwEAIfkEAAoAAAAsAAAAABgAGAAAAhaMj6nL7Q+jnLTai7PevPsPhuJIllMBADs=",
      "base64",
    );
    for (const contentType of [undefined, "IMAGE/GIF; charset=binary", "image/png"]) {
      const res = await optimizeImageBufferForWebMedia({
        buffer: gif,
        contentType,
        fileName: "dance.png",
        imageCompression: { models: [{ preferredSidePx: 12 }] },
      });
      expect(res).toMatchObject({ contentType: "image/gif", kind: "image", fileName: "dance.gif" });
      expect(res.buffer.equals(gif)).toBe(true);
    }
    const overCap = optimizeImageBufferForWebMedia({ buffer: gif, maxBytes: gif.length - 1 });
    await expect(overCap).rejects.toMatchObject({ name: "ImageOptimizationLimitError" });
    await expect(overCap).rejects.toThrow(/^GIF exceeds /);
    const imageCompression = { models: [{ maxPixels: 144 }] };
    const fromSpy = vi.spyOn(Buffer, "from");
    try {
      await optimizeImageBufferForWebMedia({
        buffer: ANIMATED_WEBP_BUFFER,
        maxBytes: 1024,
        imageCompression: { models: [{ preferredSidePx: 12 }] },
      });
      await expect(
        optimizeImageBufferForWebMedia({ buffer: gif, imageCompression }),
      ).rejects.toThrow(/dimensions exceed model image limits/i);
      expect(fromSpy).not.toHaveBeenCalled();
    } finally {
      fromSpy.mockRestore();
    }
    const stillPng = createSolidPngBuffer(24, 24, { r: 12, g: 34, b: 56 });
    const reencoded = await optimizeImageBufferForWebMedia({
      buffer: stillPng,
      contentType: "IMAGE/GIF; charset=binary",
      fileName: "photo.png",
    });
    expect(reencoded).toMatchObject({ contentType: "image/jpeg", fileName: "photo.jpg" });
  });
});
