import { createHash } from "node:crypto";
import { canonicalizeBase64, estimateBase64DecodedBytes } from "@openclaw/media-core/base64";
import { formatByteSize, resolveIntegerOption } from "@openclaw/normalization-core";
import pMap from "p-map";
import { LruCache } from "../infra/lru-cache.js";
import type { ImageContent } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readImageMetadataFromHeader } from "../media/image-header-metadata.js";
import * as imageOps from "../media/image-ops.js";
import { MAX_IMAGE_DOWNSCALE_SOURCE_PIXELS } from "../media/image-processor-config.js";
import { isTextContentBlock } from "./content-blocks.js";
import {
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_IMAGE_MAX_DIMENSION_PX,
  type ImageSanitizationLimits,
} from "./image-sanitization.js";
import type { AgentToolResult } from "./runtime/index.js";

type ToolContentBlock = AgentToolResult<unknown>["content"][number];
type ImageContentBlock = Extract<ToolContentBlock, { type: "image" }>;

export type ImageOmissionReason =
  | "invalid image payload"
  | "image size limit exceeded"
  | "image processing failed";

type ToolImageSanitizationOptions = ImageSanitizationLimits & {
  verifyDecodability?: boolean;
  onOmission?: (reason: ImageOmissionReason) => void;
};

export const MAX_IMAGE_INPUT_BYTES = 10 * 1024 * 1024;
const log = createSubsystemLogger("agents/tool-images");
const verifiedImageOutcomes = new LruCache<string | null>(4096, {
  maxBytes: 16 * 1024 * 1024,
  sizeOf: (replacement) => 128 + (replacement?.length ?? 0),
});

type PreparedImage = {
  data: string;
  mimeType: string;
  canonicalData?: string;
  omission?: { reason: ImageOmissionReason; message: string };
  digest?: string;
};
const preparedImages = new WeakMap<ImageContentBlock, PreparedImage>();

function prepareImage(block: ImageContentBlock): PreparedImage {
  const cached = preparedImages.get(block);
  if (cached?.data === block.data && cached.mimeType === block.mimeType) {
    return cached;
  }
  const prepared: PreparedImage = { data: block.data, mimeType: block.mimeType };
  if (estimateBase64DecodedBytes(block.data) > MAX_IMAGE_INPUT_BYTES) {
    prepared.omission = {
      reason: "image size limit exceeded",
      message: `omitted image payload: image exceeds input size limit (${formatBytesShort(MAX_IMAGE_INPUT_BYTES)})`,
    };
  } else {
    const data = block.data.trim();
    const canonicalData = data ? canonicalizeBase64(data) : undefined;
    if (!canonicalData) {
      prepared.omission = {
        reason: "invalid image payload",
        message: data ? "omitted image payload: invalid base64" : "omitted empty image payload",
      };
    } else if (canonicalData !== block.data) {
      prepared.canonicalData = canonicalData;
    }
  }
  preparedImages.set(block, prepared);
  return prepared;
}

function isImageTypeBlock(block: unknown): block is Record<string, unknown> & { type: "image" } {
  return (
    Boolean(block) && typeof block === "object" && (block as { type?: unknown }).type === "image"
  );
}

function isImageBlock(block: unknown): block is ImageContentBlock {
  return (
    isImageTypeBlock(block) && typeof block.data === "string" && typeof block.mimeType === "string"
  );
}

function inferMimeTypeFromBase64(base64: string): string | undefined {
  if (base64.startsWith("/9j/")) {
    return "image/jpeg";
  }
  if (base64.startsWith("iVBOR")) {
    return "image/png";
  }
  if (base64.startsWith("R0lGOD")) {
    return "image/gif";
  }
  return undefined;
}

function imageWithinLimits(
  buffer: Buffer,
  metadata: imageOps.ImageMetadata | null,
  maxDimensionPx: number,
  maxBytes: number,
  maxInputPixels: number,
): boolean {
  return (
    metadata !== null &&
    metadata.width > 0 &&
    metadata.height > 0 &&
    buffer.byteLength <= maxBytes &&
    metadata.width <= maxDimensionPx &&
    metadata.height <= maxDimensionPx &&
    metadata.width * metadata.height <= maxInputPixels
  );
}

function formatBytesShort(bytes: number): string {
  return formatByteSize(bytes, {
    style: "legacy-binary",
    maxUnit: "mega",
    separator: "",
    fractionDigits: (_value, unit) => (unit === "mega" ? 2 : unit === "kilo" ? 1 : 0),
  });
}

function fileNameFromPathLike(pathLike: string): string | undefined {
  const value = pathLike.trim();
  if (!value) {
    return undefined;
  }

  const url = URL.parse(value);
  if (url) {
    return url.pathname.split("/").findLast(Boolean);
  }

  return value.replaceAll("\\", "/").split("/").findLast(Boolean);
}

function inferImageFileName(params: {
  block: ImageContentBlock;
  label?: string;
}): string | undefined {
  const explicitKeys = ["fileName", "filename", "path", "url"] as const;
  for (const key of explicitKeys) {
    const raw = Reflect.get(params.block, key);
    if (typeof raw !== "string") {
      continue;
    }
    const candidate = fileNameFromPathLike(raw);
    if (candidate) {
      return candidate;
    }
  }

  const name = Reflect.get(params.block, "name");
  if (typeof name === "string" && name.trim().length > 0) {
    return name.trim();
  }

  if (params.label?.startsWith("read:")) {
    return fileNameFromPathLike(params.label.slice("read:".length));
  }
  return undefined;
}

async function verifyImageDecodability(buffer: Buffer): Promise<boolean> {
  try {
    await imageOps.resizeToJpeg({ buffer, maxSide: 1, quality: 1, withoutEnlargement: true });
    return true;
  } catch (err) {
    if (!imageOps.isImageProcessorUnavailableError(err)) {
      throw err;
    }
    return false;
  }
}

export async function sanitizeContentBlocksImages(
  blocks: ToolContentBlock[],
  label: string,
  opts: ToolImageSanitizationOptions = {},
): Promise<ToolContentBlock[]> {
  const maxDimensionPx = resolveIntegerOption(opts.maxDimensionPx, DEFAULT_IMAGE_MAX_DIMENSION_PX, {
    min: 1,
  });
  const maxBytes = resolveIntegerOption(opts.maxBytes, DEFAULT_IMAGE_MAX_BYTES, { min: 1 });
  const inFlight = new Map<
    string,
    Promise<
      | { ok: true; base64: string; mimeType: string }
      | { ok: false; err: unknown; failureReason: ImageOmissionReason }
    >
  >();
  const sanitizeBlock = async (
    block: ToolContentBlock,
  ): Promise<{ block: ToolContentBlock; omission?: ImageOmissionReason }> => {
    if (!isImageBlock(block)) {
      if (isImageTypeBlock(block)) {
        return {
          block: {
            type: "text",
            text: `[${label}] omitted image payload: missing data or mimeType`,
          },
          omission: "invalid image payload",
        };
      }
      return { block };
    }

    const prepared = prepareImage(block);
    if (prepared.omission) {
      return {
        block: { type: "text", text: `[${label}] ${prepared.omission.message}` },
        omission: prepared.omission.reason,
      };
    }
    const canonicalData = prepared.canonicalData ?? prepared.data;
    let failureReason: ImageOmissionReason = "image processing failed";
    try {
      const inferredMimeType = inferMimeTypeFromBase64(canonicalData);
      const mimeType = inferredMimeType ?? block.mimeType;
      const fileName = inferImageFileName({ block, label });
      const verifyDecodability = opts.verifyDecodability;
      const computeSanitized = async (): Promise<
        | { ok: true; base64: string; mimeType: string }
        | { ok: false; err: unknown; failureReason: ImageOmissionReason }
      > => {
        let localFailureReason: ImageOmissionReason = "image processing failed";
        try {
          const buf = Buffer.from(canonicalData, "base64");
          const meta = readImageMetadataFromHeader(buf) ?? (await imageOps.getImageMetadata(buf));
          const overBytes = buf.byteLength > maxBytes;
          const overDimensions =
            meta !== null && (meta.width > maxDimensionPx || meta.height > maxDimensionPx);
          if (
            imageWithinLimits(buf, meta, maxDimensionPx, maxBytes, imageOps.MAX_IMAGE_INPUT_PIXELS)
          ) {
            if (cacheKey !== undefined && (await verifyImageDecodability(buf))) {
              verifiedImageOutcomes.set(cacheKey, null);
            }
            return { ok: true, base64: canonicalData, mimeType };
          }

          const maxDim = meta ? Math.max(meta.width, meta.height) : maxDimensionPx;
          const sideStart = maxDim > 0 ? Math.min(maxDimensionPx, maxDim) : maxDimensionPx;
          const sideGrid = imageOps.buildImageResizeSideGrid(maxDimensionPx, sideStart);

          const sourcePixels = meta ? `${meta.width}x${meta.height}px` : "unknown";
          const sourceWithFile = fileName ? `${fileName} ${sourcePixels}` : sourcePixels;
          const sourceDetails = {
            label,
            fileName,
            sourceMimeType: mimeType,
            sourceWidth: meta?.width,
            sourceHeight: meta?.height,
            sourceBytes: buf.byteLength,
          };
          let smallestSize: number | undefined;
          for (const side of sideGrid) {
            for (const quality of imageOps.IMAGE_REDUCE_QUALITY_STEPS) {
              const candidateBuffer = await imageOps.resizeToJpeg({
                buffer: buf,
                maxSide: side,
                quality,
                withoutEnlargement: true,
                maxInputPixels: MAX_IMAGE_DOWNSCALE_SOURCE_PIXELS,
              });
              if (smallestSize === undefined || candidateBuffer.byteLength < smallestSize) {
                smallestSize = candidateBuffer.byteLength;
              }
              if (candidateBuffer.byteLength <= maxBytes) {
                const byteReductionPct =
                  buf.byteLength > 0
                    ? Number(
                        (
                          ((buf.byteLength - candidateBuffer.byteLength) / buf.byteLength) *
                          100
                        ).toFixed(1),
                      )
                    : 0;
                log.info(
                  `Image resized to fit limits: ${sourceWithFile} ${formatBytesShort(buf.byteLength)} -> ${formatBytesShort(candidateBuffer.byteLength)} (${byteReductionPct < 0 ? "+" : ""}${-byteReductionPct}%)`,
                  {
                    ...sourceDetails,
                    maxBytes,
                    maxDimensionPx,
                    triggerOverBytes: overBytes,
                    triggerOverDimensions: overDimensions,
                    outputMimeType: "image/jpeg",
                    outputBytes: candidateBuffer.byteLength,
                    outputQuality: quality,
                    outputMaxSide: side,
                    byteReductionPct,
                  },
                );
                const replacementBase64 = candidateBuffer.toString("base64");
                if (cacheKey !== undefined) {
                  verifiedImageOutcomes.set(cacheKey, replacementBase64);
                }
                return { ok: true, base64: replacementBase64, mimeType: "image/jpeg" };
              }
            }
          }

          const bestSize = smallestSize ?? buf.byteLength;
          log.warn(
            `Image resize failed to fit limits: ${sourceWithFile} best=${formatBytesShort(bestSize)} limit=${formatBytesShort(maxBytes)}`,
            {
              ...sourceDetails,
              maxDimensionPx,
              maxBytes,
              smallestCandidateBytes: bestSize,
              triggerOverBytes: overBytes,
              triggerOverDimensions: overDimensions,
            },
          );
          localFailureReason = "image size limit exceeded";
          throw new Error(
            `Image could not be reduced below ${formatBytesShort(maxBytes)} (got ${formatBytesShort(bestSize)})`,
          );
        } catch (err) {
          return { ok: false, err, failureReason: localFailureReason };
        }
      };

      const cacheKey = verifyDecodability
        ? `${(prepared.digest ??= createHash("sha256").update(canonicalData).digest("base64url"))}:${maxDimensionPx}:${maxBytes}`
        : undefined;
      const resized = await (async (): Promise<{ base64: string; mimeType: string }> => {
        const cached = cacheKey === undefined ? undefined : verifiedImageOutcomes.get(cacheKey);
        if (cached !== undefined) {
          return cached === null
            ? { base64: canonicalData, mimeType }
            : { base64: cached, mimeType: "image/jpeg" };
        }
        let pending = cacheKey === undefined ? undefined : inFlight.get(cacheKey);
        if (!pending) {
          pending = computeSanitized();
          if (cacheKey !== undefined) {
            inFlight.set(cacheKey, pending);
          }
        }
        const outcome = await pending;
        if (!outcome.ok) {
          failureReason = outcome.failureReason;
          throw outcome.err;
        }
        return outcome.base64 === canonicalData
          ? { base64: outcome.base64, mimeType }
          : { base64: outcome.base64, mimeType: outcome.mimeType };
      })();
      const sanitized =
        resized.base64 === block.data && resized.mimeType === block.mimeType
          ? block
          : { ...block, data: resized.base64, mimeType: resized.mimeType };
      if (resized.base64 === canonicalData) {
        preparedImages.set(sanitized, {
          data: resized.base64,
          mimeType: resized.mimeType,
          digest: prepared.digest,
        });
      }
      return { block: sanitized };
    } catch (err) {
      return {
        block: { type: "text", text: `[${label}] omitted image payload: ${String(err)}` },
        omission: failureReason,
      };
    }
  };

  let imageBlockCount = 0;
  for (const block of blocks) {
    if (isImageTypeBlock(block)) {
      imageBlockCount += 1;
      if (imageBlockCount > 1) {
        break;
      }
    }
  }
  const results =
    imageBlockCount > 1
      ? await pMap(blocks, sanitizeBlock, { concurrency: 4 })
      : await (async () => {
          const singleOut: Array<{ block: ToolContentBlock; omission?: ImageOmissionReason }> = [];
          for (const block of blocks) {
            singleOut.push(await sanitizeBlock(block));
          }
          return singleOut;
        })();
  const out: ToolContentBlock[] = [];
  for (const entry of results) {
    out.push(entry.block);
    if (entry.omission) {
      opts.onOmission?.(entry.omission);
    }
  }
  return out;
}

export async function sanitizeImageBlocks(
  images: ImageContent[],
  label: string,
  opts: ToolImageSanitizationOptions = {},
): Promise<{ images: ImageContent[]; dropped: number }> {
  if (images.length === 0) {
    return { images, dropped: 0 };
  }
  const sanitized = await sanitizeContentBlocksImages(images as ToolContentBlock[], label, opts);
  const next = sanitized.filter(isImageBlock);
  return { images: next, dropped: Math.max(0, images.length - next.length) };
}

export async function sanitizeToolResultImages(
  result: AgentToolResult<unknown>,
  label: string,
  opts: ImageSanitizationLimits = {},
): Promise<AgentToolResult<unknown>> {
  const content = result.content;
  if (!content.some((block) => isImageTypeBlock(block) || isTextContentBlock(block))) {
    return result;
  }

  const next = await sanitizeContentBlocksImages(content, label, opts);
  return { ...result, content: next };
}
