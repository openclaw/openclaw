// Browser tests cover screenshot plugin behavior.
import fs from "node:fs/promises";
import { getImageMetadata } from "openclaw/plugin-sdk/media-runtime";
import { createSolidPngBuffer } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import {
  normalizeBrowserScreenshot,
  probeScreenshotViewport,
  readScreenshotViewport,
} from "./screenshot.js";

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
});

it.each([
  null,
  { width: "page text", height: 1080 },
  { width: Number.NaN, height: 1080 },
  { width: 1920, height: 0 },
])("omits untrusted or invalid viewport metadata: %j", async (value) => {
  expect(await readScreenshotViewport(Promise.resolve(value))).toBeUndefined();
});

it("bounds optional viewport reads without failing the capture", async () => {
  vi.useFakeTimers();
  try {
    const pending = readScreenshotViewport(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toBeUndefined();
    expect(
      await readScreenshotViewport(Promise.reject(new Error("no execution context"))),
    ).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("withholds owned viewport mappings at desktop page zoom even when pinch scale is one", async () => {
  const send = vi.fn(async () => ({
    cssLayoutViewport: { clientWidth: 1024, clientHeight: 576 },
    cssVisualViewport: {
      clientWidth: 1024,
      clientHeight: 576,
      scale: 1,
      zoom: 1.25,
      offsetX: 0,
      offsetY: 0,
    },
  }));
  expect(
    await readScreenshotViewport(probeScreenshotViewport(send, { width: 1280, height: 720 })),
  ).toBeUndefined();
});

it("omits geometry rather than evaluating in the main world when isolation has no context ID", async () => {
  const send = vi.fn(async (method: string) => {
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "main" } } };
    }
    return {};
  });
  const metrics = {
    cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 },
    cssVisualViewport: {
      clientWidth: 1280,
      clientHeight: 720,
      scale: 1,
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    },
  };
  expect(
    await readScreenshotViewport(probeScreenshotViewport(send, undefined, metrics)),
  ).toBeUndefined();
  expect(send).not.toHaveBeenCalledWith("Runtime.evaluate", expect.anything());
});
