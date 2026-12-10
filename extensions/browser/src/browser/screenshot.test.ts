// Browser tests cover screenshot plugin behavior.
import fs from "node:fs/promises";
import { getImageMetadata } from "openclaw/plugin-sdk/media-runtime";
import { createSolidPngBuffer } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it } from "vitest";
import { normalizeBrowserScreenshot, readCaptureHeaderDimensions } from "./screenshot.js";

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

  it("reads capture dimensions from PNG and JPEG headers", async () => {
    const jpeg = await fs.readFile("test/fixtures/media/roof-camera-sky.jpg");

    expect(readCaptureHeaderDimensions(jpeg)).toEqual(await getImageMetadata(jpeg));
    expect(readCaptureHeaderDimensions(createSolidPngBuffer(7, 9, { r: 1, g: 2, b: 3 }))).toEqual({
      width: 7,
      height: 9,
    });
    expect(readCaptureHeaderDimensions(Buffer.from("not an image"))).toBeNull();
  });

  it("rejects bytes whose dimensions cannot be read instead of passing them through", async () => {
    await expect(
      normalizeBrowserScreenshot(Buffer.from("not an image"), { maxSide: 2000 }),
    ).rejects.toThrow();
  });
});
