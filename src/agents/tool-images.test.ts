import { readFile } from "node:fs/promises";
import { canonicalizeBase64 } from "@openclaw/media-core/base64";
import { expectDefined } from "@openclaw/normalization-core";
import { RastermillUnavailableError } from "rastermill";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createNoisyPngBuffer,
  createSolidPngBuffer,
  createTinyJpegBuffer,
} from "../../test/helpers/image-fixtures.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import { convertHeicToJpeg, getImageMetadata, resizeToJpeg } from "../media/image-ops.js";
import {
  sanitizeContentBlocksImages,
  sanitizeImageBlocks,
  sanitizeToolResultImages,
} from "./tool-images.js";

vi.mock("../media/image-ops.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../media/image-ops.js")>();
  return {
    ...actual,
    convertHeicToJpeg: vi.fn(actual.convertHeicToJpeg),
    resizeToJpeg: vi.fn(actual.resizeToJpeg),
  };
});

vi.mock("@openclaw/media-core/base64", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openclaw/media-core/base64")>();
  return { ...actual, canonicalizeBase64: vi.fn(actual.canonicalizeBase64) };
});

function imageBlock(data: Buffer | string) {
  return {
    type: "image" as const,
    data: typeof data === "string" ? data : data.toString("base64"),
    mimeType: "image/png",
  };
}
function omitted(text: string) {
  return [{ type: "text", text: `[test] omitted image payload: ${text}` }];
}
const solidImage = (width: number, height: number) =>
  imageBlock(createSolidPngBuffer(width, height, { r: 17, g: 31, b: 47 }));
describe("tool image sanitizing", () => {
  const getImageBlock = (blocks: Awaited<ReturnType<typeof sanitizeContentBlocksImages>>) =>
    expectDefined(
      blocks.find((block) => block.type === "image"),
      "expected image block",
    );
  const sanitize = (
    data: Buffer | string,
    options?: Parameters<typeof sanitizeContentBlocksImages>[2],
  ) => sanitizeContentBlocksImages([imageBlock(data)], "test", options);

  describe("persisted image outcome cache", () => {
    const resizeToJpegMock = vi.mocked(resizeToJpeg);
    const replay = (block: ReturnType<typeof imageBlock>, maxDimensionPx?: number) =>
      sanitizeContentBlocksImages([block], "session:history", {
        verifyDecodability: true,
        maxDimensionPx,
      });

    beforeEach(() => {
      resizeToJpegMock.mockClear();
    });

    it("preserves native HEIC and rejects a partial JPEG from the same source", async () => {
      const source = await readFile(
        new URL("../gateway/fixtures/thumbnail-still.heic", import.meta.url),
      );
      const block = { ...imageBlock(source), mimeType: "image/heic" };
      resizeToJpegMock.mockResolvedValueOnce(createTinyJpegBuffer());
      expect(await replay(block, 997)).toEqual([block]);
      expect(resizeToJpegMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ maxSide: 1, withoutEnlargement: true }),
      );
      resizeToJpegMock.mockClear();
      vi.mocked(convertHeicToJpeg).mockResolvedValueOnce(createTinyJpegBuffer());
      const onOmission = vi.fn();
      expect(
        await sanitizeImageBlocks([block], "prompt:images", {
          convertHeic: true,
          maxDimensionPx: 997,
          verifyDecodability: true,
          onOmission,
        }),
      ).toEqual({ images: [], dropped: 1 });
      expect(resizeToJpegMock).not.toHaveBeenCalled();
      expect(onOmission).toHaveBeenCalledExactlyOnceWith("incomplete HEIC image");
    });

    const convertedReplay = async (block: ReturnType<typeof imageBlock>, maxDimensionPx?: number) =>
      (
        await sanitizeImageBlocks([block], "prompt:images", {
          verifyDecodability: true,
          convertHeic: true,
          maxDimensionPx,
        })
      ).images;
    const matchingJpeg = async () => {
      const jpeg = await resizeToJpeg({
        buffer: createSolidPngBuffer(160, 96, { r: 1, g: 2, b: 3 }),
        maxSide: 160,
        quality: 90,
        withoutEnlargement: true,
      });
      resizeToJpegMock.mockClear();
      return jpeg;
    };

    it("converts a small HEIC prompt image to JPEG and reuses it on HEIF replay", async () => {
      const source = await readFile(
        new URL("../gateway/fixtures/thumbnail-still.heic", import.meta.url),
      );
      const block = { ...imageBlock(source), mimeType: "image/heic" };
      const jpeg = await matchingJpeg();
      vi.mocked(convertHeicToJpeg).mockResolvedValueOnce(jpeg);

      const result = await sanitizeImageBlocks([block], "prompt:images", {
        verifyDecodability: true,
        convertHeic: true,
      });
      const expected = { ...imageBlock(jpeg), mimeType: "image/jpeg" };
      expect(result).toEqual({ images: [expected], dropped: 0 });
      expect(convertHeicToJpeg).toHaveBeenLastCalledWith(source);
      expect(resizeToJpegMock).not.toHaveBeenCalled();
      expect(await convertedReplay({ ...block, mimeType: "image/heif" })).toEqual([expected]);
    });

    it("retries HEIC conversion after an uncached in-limit fallback", async () => {
      const source = await readFile(
        new URL("../gateway/fixtures/thumbnail-still.heic", import.meta.url),
      );
      const block = { ...imageBlock(source), mimeType: "image/heic" };
      const unavailable = new RastermillUnavailableError("encode", "backend missing");
      const jpeg = await matchingJpeg();
      vi.mocked(convertHeicToJpeg).mockRejectedValueOnce(unavailable).mockResolvedValueOnce(jpeg);
      expect(await convertedReplay(block, 1023)).toEqual([block]);
      expect(await convertedReplay(block, 1023)).toEqual([
        { ...imageBlock(jpeg), mimeType: "image/jpeg" },
      ]);
      vi.mocked(convertHeicToJpeg).mockRejectedValueOnce(unavailable);
      expect(
        await sanitizeImageBlocks([block], "prompt:images", {
          maxDimensionPx: 1,
          convertHeic: true,
        }),
      ).toEqual({
        images: [],
        dropped: 1,
      });
    });

    it("prepares unchanged image bytes once and revalidates edits", async () => {
      const canonicalize = vi.mocked(canonicalizeBase64).mockClear();
      const original = solidImage(35, 24);
      const block = {
        ...original,
        data: ` ${original.data.slice(0, 12)}\n${original.data.slice(12)} `,
      };
      const other = Object.freeze(solidImage(36, 24));
      const first = getImageBlock(await replay(block));
      expect(first).toEqual(original);
      expect(getImageBlock(await replay(other))).toBe(other);
      expect(await replay(block)).toEqual([original]);
      expect(await replay(other)).toEqual([other]);
      expect(await replay(first)).toEqual([original]);
      expect(canonicalize).toHaveBeenCalledTimes(2);

      block.data = 'AA==" onerror="alert(1)';
      expect(await replay(block)).toEqual([
        { type: "text", text: "[session:history] omitted image payload: invalid base64" },
      ]);
      block.data = original.data;
      block.mimeType = "image/jpeg";
      expect(await replay(block)).toEqual([original]);
      expect(canonicalize).toHaveBeenCalledTimes(4);
      block.mimeType = "image/gif";
      expect(await replay(block)).toEqual([original]);
      expect(canonicalize).toHaveBeenCalledTimes(5);
    });

    it("reuses rejected bytes without retaining the caller's label", async () => {
      const canonicalize = vi.mocked(canonicalizeBase64).mockClear();
      const block = imageBlock("invalid!");
      for (const label of ["first", "second"]) {
        expect(await sanitizeContentBlocksImages([block], label)).toEqual([
          { type: "text", text: `[${label}] omitted image payload: invalid base64` },
        ]);
      }
      expect(canonicalize).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
      "caches verified replay and retries unavailable backend=%s",
      async (unavailable) => {
        const block = solidImage(unavailable ? 33 : 32, 24);
        if (unavailable) {
          resizeToJpegMock.mockRejectedValueOnce(
            new RastermillUnavailableError("encode", "backend missing"),
          );
        }
        expect(await replay(block)).toEqual([block]);
        expect(await replay(block)).toEqual([block]);
        expect(resizeToJpegMock).toHaveBeenCalledTimes(unavailable ? 2 : 1);
        if (!unavailable) {
          expect(getImageBlock(await replay(block, 16)).mimeType).toBe("image/jpeg");
          expect(resizeToJpegMock).toHaveBeenCalledTimes(2);
        }
      },
    );

    it("keeps encoder error details out of prompt image omission reasons", async () => {
      const onOmission = vi.fn();
      resizeToJpegMock.mockRejectedValueOnce(new Error("fixture/private-source.png"));
      const result = await sanitizeImageBlocks([solidImage(7, 13)], "prompt:images", {
        verifyDecodability: true,
        onOmission,
      });
      expect(result).toEqual({ images: [], dropped: 1 });
      expect(onOmission.mock.calls).toEqual([["image processing failed"]]);
    });

    it("evicts older replacements when retained bytes exceed the budget", async () => {
      const blocks = Array.from({ length: 8 }, (_, index) => solidImage(2001, 16 + index));
      const replacement = Buffer.alloc(3 * 1024 * 1024);
      const replaced = (block: (typeof blocks)[number]) => [
        { ...block, data: replacement.toString("base64"), mimeType: "image/jpeg" },
      ];
      for (const block of blocks) {
        resizeToJpegMock.mockResolvedValueOnce(replacement);
        expect(await replay(block)).toEqual(replaced(block));
      }
      resizeToJpegMock.mockClear();

      const last = expectDefined(blocks.at(-1), "last image");
      expect(await replay(last)).toEqual(replaced(last));
      expect(resizeToJpegMock).not.toHaveBeenCalled();
      const first = expectDefined(blocks[0], "first image");
      expect(getImageBlock(await replay(first)).mimeType).toBe("image/jpeg");
      expect(resizeToJpegMock).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    { name: "nonempty text", block: { type: "text", text: "hello" }, admitted: true },
    { name: "nonstring text", block: { type: "text", text: 42 }, admitted: false },
  ])("preserves text-only admission and identity for $name", async ({ block, admitted }) => {
    const content = [block] as Parameters<typeof sanitizeToolResultImages>[0]["content"];
    const details = { marker: "retained" };
    const result = { content, details };
    const original = structuredClone(result);
    const sanitized = await sanitizeToolResultImages(result, "test:text");
    expect([sanitized === result, sanitized.content === content]).toEqual([!admitted, !admitted]);
    expect(sanitized.content).toEqual([block]);
    expect(sanitized.content[0]).toBe(block);
    expect(sanitized.details).toBe(details);
    expect(result).toEqual(original);
  });

  it("shrinks oversized images to the configured byte limit", async () => {
    const maxBytes = 64 * 1024;
    const bigPng = createNoisyPngBuffer(300, 300);
    expect(bigPng.byteLength).toBeGreaterThan(maxBytes);

    const image = getImageBlock(await sanitize(bigPng, { maxBytes }));
    expect(Buffer.from(image.data, "base64").byteLength).toBeLessThanOrEqual(maxBytes);
    expect(image.mimeType).toBe("image/jpeg");
  }, 20_000);

  it("sanitizes image arrays and reports drops", async () => {
    const { images: out, dropped } = await sanitizeImageBlocks([solidImage(420, 120)], "test", {
      maxDimensionPx: 120,
    });
    expect(dropped).toBe(0);
    expect(out.length).toBe(1);
    const meta = await getImageMetadata(Buffer.from(getImageBlock(out).data, "base64"));
    expect(meta?.width).toBeLessThanOrEqual(120);
    expect(meta?.height).toBeLessThanOrEqual(120);
  }, 20_000);

  it("downscales a tall screenshot above the generic decode cap", async () => {
    const tall = createSolidPngBuffer(2000, 12_600, { r: 17, g: 31, b: 47 });
    const image = getImageBlock(await sanitize(tall, { maxDimensionPx: 1200 }));
    expect(image.mimeType).toBe("image/jpeg");
    expect(await getImageMetadata(Buffer.from(image.data, "base64"))).toMatchObject({
      height: 1200,
    });
  }, 20_000);

  it.each([false, true])(
    "checks the full 48 MP HEIC frame before bounded resize, convertHeic=%s",
    async (convertHeic) => {
      const source = await readFile(
        new URL("../gateway/fixtures/thumbnail-still.heic", import.meta.url),
      );
      const extent = source.indexOf("ispe");
      expect(extent).toBeGreaterThanOrEqual(0);
      source.writeUInt32BE(8000, extent + 8);
      source.writeUInt32BE(6000, extent + 12);
      const fullFrame = Buffer.from(createTinyJpegBuffer());
      const frameMarker = fullFrame.indexOf(Buffer.from([0xff, 0xc0]));
      expect(frameMarker).toBeGreaterThanOrEqual(0);
      fullFrame.writeUInt16BE(6000, frameMarker + 5);
      fullFrame.writeUInt16BE(8000, frameMarker + 7);
      const resized = createTinyJpegBuffer();
      using worker = vi
        .spyOn(WorkerTaskPool.prototype, "run")
        .mockResolvedValueOnce({ kind: "encode", value: { data: fullFrame } })
        .mockResolvedValueOnce({ kind: "encode", value: { data: resized } });
      const result = await sanitizeImageBlocks(
        [{ ...imageBlock(source), mimeType: "image/heic" }],
        "test",
        { convertHeic, maxDimensionPx: 1200, maxBytes: resized.length },
      );

      expect(result).toEqual({
        images: [{ ...imageBlock(resized), mimeType: "image/jpeg" }],
        dropped: 0,
      });
      expect(worker).toHaveBeenCalledTimes(2);
      const requests = worker.mock.calls.map(([prepare]) =>
        typeof prepare === "function" ? prepare() : prepare,
      );
      expect(requests[0]).toMatchObject({
        kind: "encode",
        limits: { inputPixels: 64_000_000, outputPixels: 64_000_000 },
      });
      expect(requests[0]).toHaveProperty("options", { format: "jpeg" });
      expect(requests[0]).toHaveProperty("input", Uint8Array.from(source));
      expect(requests[1]).toMatchObject({
        kind: "encode",
        limits: { inputPixels: 64_000_000, outputPixels: 25_000_000 },
        options: { format: "jpeg", resize: { maxSide: 1200, enlarge: false } },
      });
      expect(requests[1]).toHaveProperty("input", Uint8Array.from(fullFrame));
    },
  );

  it("uses default image limits for non-finite options", async () => {
    const jpeg = createTinyJpegBuffer();
    const limits = { maxDimensionPx: Number.NaN, maxBytes: Number.NaN };
    const image = getImageBlock(await sanitize(jpeg, limits));
    expect(image).toMatchObject({ mimeType: "image/jpeg", data: jpeg.toString("base64") });
  });

  it("screenshot-shaped tool result with malformed image produces text fallback", async () => {
    const missing = undefined as unknown as string;
    const sanitized = await sanitizeToolResultImages(
      { content: [{ type: "image", data: missing, mimeType: missing }], details: {} },
      "browser:screenshot",
    );
    expect(sanitized.content).toEqual([
      { type: "text", text: expect.stringContaining("missing data or mimeType") },
    ]);
  });

  it.each([
    ["invalid base64", (): string => 'AA==" onerror="alert(1)'],
    [
      "image exceeds input size limit (10.00MB)",
      (): string => "A".repeat(Math.ceil((10 * 1024 * 1024 + 1) / 3) * 4),
    ],
  ] as const)("rejects unsafe input: %s", async (reason, payload) => {
    expect(await sanitize(payload())).toStrictEqual(omitted(reason));
  });
});
