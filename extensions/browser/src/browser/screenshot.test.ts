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

  it("reports the captured size of a screenshot above the image probe limit", async () => {
    const tallPng = createSolidPngBuffer(1000, 25_100, { r: 250, g: 250, b: 250 });
    expect(await getImageMetadata(tallPng)).toBeNull();

    const normalized = await normalizeBrowserScreenshot(tallPng, { maxSide: 2000 });

    expect(normalized.sourceDimensions).toEqual({ width: 1000, height: 25_100 });
  }, 120_000);

  it("keeps already-small screenshots unchanged", async () => {
    const jpeg = await fs.readFile("test/fixtures/media/roof-camera-sky.jpg");

    const normalized = await normalizeBrowserScreenshot(jpeg, {
      maxSide: 2000,
    });

    expect(normalized.buffer.equals(jpeg)).toBe(true);
  });
});
