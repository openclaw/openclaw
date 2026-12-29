import type { AnnotationItem } from "./screenshot-annotate.js";

export type ScreenshotCapture = {
  closedSelectMenuId?: string;
  buffer: Buffer;
  labels?: number;
  skipped?: number;
  truncated?: boolean;
  annotations?: AnnotationItem[];
  viewport?: { width: number; height: number };
};

export const SCREENSHOT_VIEWPORT_EXPRESSION =
  "visualViewport.scale === 1 ? [innerWidth, innerHeight] : null";

export function readScreenshotViewport(value: unknown): ScreenshotCapture["viewport"] {
  if (!Array.isArray(value)) {
    return undefined;
  }
  // SAFETY: Array.isArray narrowed the page value; elements stay unknown until checked below.
  const [width, height] = value as unknown[];
  return typeof width === "number" &&
    typeof height === "number" &&
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0
    ? { width, height }
    : undefined;
}

export const DEFAULT_BROWSER_SCREENSHOT_MAX_SIDE = 2000;
export const DEFAULT_BROWSER_SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;

export async function normalizeBrowserScreenshot(
  buffer: Buffer,
  opts?: {
    maxSide?: number;
  },
): Promise<{
  buffer: Buffer;
  contentType?: "image/jpeg";
  sourceDimensions: { width: number; height: number } | null;
}> {
  const { buildImageResizeSideGrid, getImageMetadata, IMAGE_REDUCE_QUALITY_STEPS, resizeToJpeg } =
    await import("openclaw/plugin-sdk/media-runtime");
  const maxSide = Math.max(1, Math.round(opts?.maxSide ?? DEFAULT_BROWSER_SCREENSHOT_MAX_SIDE));
  const maxBytes = DEFAULT_BROWSER_SCREENSHOT_MAX_BYTES;

  const probed = await getImageMetadata(buffer);

  if (
    probed &&
    buffer.byteLength <= maxBytes &&
    probed.width <= maxSide &&
    probed.height <= maxSide
  ) {
    return { buffer, sourceDimensions: probed };
  }

  const { MAX_IMAGE_DOWNSCALE_SOURCE_PIXELS, readImageMetadataFromHeader } =
    await import("openclaw/plugin-sdk/image-header-runtime");
  const meta = probed ?? readImageMetadataFromHeader(buffer);

  if (meta && meta.width * meta.height > MAX_IMAGE_DOWNSCALE_SOURCE_PIXELS) {
    throw new Error(
      `Screenshot is ${meta.width}x${meta.height}, over the ${MAX_IMAGE_DOWNSCALE_SOURCE_PIXELS.toLocaleString("en-US")} pixel limit. Take a viewport or element screenshot instead.`,
    );
  }

  const sideStart = meta ? Math.min(maxSide, Math.max(meta.width, meta.height)) : maxSide;
  const sideGrid = buildImageResizeSideGrid(maxSide, sideStart);

  let smallestSize: number | undefined;
  for (const side of sideGrid) {
    for (const quality of IMAGE_REDUCE_QUALITY_STEPS) {
      const out = await resizeToJpeg({
        buffer,
        maxSide: side,
        quality,
        withoutEnlargement: true,
        maxInputPixels: MAX_IMAGE_DOWNSCALE_SOURCE_PIXELS,
      });

      smallestSize = Math.min(smallestSize ?? Infinity, out.byteLength);

      if (out.byteLength <= maxBytes) {
        return { buffer: out, contentType: "image/jpeg", sourceDimensions: meta };
      }
    }
  }

  const bestSize = smallestSize ?? buffer.byteLength;
  throw new Error(
    `Browser screenshot could not be reduced below ${(maxBytes / (1024 * 1024)).toFixed(0)}MB (got ${(bestSize / (1024 * 1024)).toFixed(2)}MB)`,
  );
}
