import fs from "node:fs/promises";
import { getImageMetadata } from "openclaw/plugin-sdk/media-runtime";
import { createSolidPngBuffer } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it } from "vitest";
import { normalizeBrowserScreenshot } from "./screenshot.js";

describe("browser screenshot normalization", () => {
  it("shrinks oversized images to <=2000x2000 and <=5MB", async () => {
    const bigPng = createSolidPngBuffer(2100, 2100, { r: 12, g: 34, b: 56 });

    const normalized = await normalizeBrowserScreenshot(bigPng, {
      maxSide: 2000,
    });

    expect(normalized.buffer.byteLength).toBeLessThanOrEqual(5 * 1024 * 1024);
    const meta = await getImageMetadata(normalized.buffer);
    expect(meta?.width).toBeLessThanOrEqual(2000);
    expect(meta?.height).toBeLessThanOrEqual(2000);
    expect(normalized.buffer[0]).toBe(0xff);
    expect(normalized.buffer[1]).toBe(0xd8);
  }, 120_000);

  it("keeps already-small screenshots unchanged", async () => {
    const jpeg = await fs.readFile("test/fixtures/media/roof-camera-sky.jpg");

    const normalized = await normalizeBrowserScreenshot(jpeg, {
      maxSide: 2000,
    });

    expect(normalized.buffer.equals(jpeg)).toBe(true);
  });

  it("downscales a full-page screenshot above the shared 25 MP decode limit", async () => {
    const tallPng = createSolidPngBuffer(1954, 15373, { r: 12, g: 34, b: 56 });
    expect(await getImageMetadata(tallPng)).toBeNull();

    const normalized = await normalizeBrowserScreenshot(tallPng, { maxSide: 2000 });

    expect(normalized.contentType).toBe("image/jpeg");
    expect(await getImageMetadata(normalized.buffer)).toEqual({ width: 254, height: 2000 });
    expect(normalized.sourceDimensions).toEqual({ width: 1954, height: 15373 });
  }, 120_000);

  it("tells the user how to retry a capture above the 64 MP source limit", async () => {
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
    header.writeUInt32BE(13, 8);
    header.write("IHDR", 12, "latin1");
    header.writeUInt32BE(4285, 16);
    header.writeUInt32BE(15478, 20);

    await expect(normalizeBrowserScreenshot(header)).rejects.toThrow(
      "Screenshot is 4285x15478, over the 64,000,000 pixel limit. Take a viewport or element screenshot instead.",
    );
  });

  it("rejects bytes whose dimensions cannot be read instead of passing them through", async () => {
    await expect(
      normalizeBrowserScreenshot(Buffer.from("not an image"), { maxSide: 2000 }),
    ).rejects.toThrow();
  });
});
