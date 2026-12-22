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

function readPngOrJpegSize(buffer: Buffer): { width: number; height: number } | null {
  if (
    buffer.length >= 24 &&
    buffer.readUInt32BE(0) === 0x89504e47 &&
    buffer.toString("latin1", 12, 16) === "IHDR"
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 <= buffer.length && buffer[offset] === 0xff) {
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        const height = buffer.readUInt16BE(offset + 5);
        const width = buffer.readUInt16BE(offset + 7);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += 2 + length;
    }
  }
  return null;
}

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

  const meta = await getImageMetadata(buffer);
  const sourceDimensions = meta ?? readPngOrJpegSize(buffer);
  const width = meta?.width ?? 0;
  const height = meta?.height ?? 0;
  const maxDim = Math.max(width, height);

  if (buffer.byteLength <= maxBytes && (maxDim === 0 || (width <= maxSide && height <= maxSide))) {
    return { buffer, sourceDimensions };
  }

  const sideStart = maxDim > 0 ? Math.min(maxSide, maxDim) : maxSide;
  const sideGrid = buildImageResizeSideGrid(maxSide, sideStart);

  let smallestSize: number | undefined;
  for (const side of sideGrid) {
    for (const quality of IMAGE_REDUCE_QUALITY_STEPS) {
      const out = await resizeToJpeg({
        buffer,
        maxSide: side,
        quality,
        withoutEnlargement: true,
      });

      smallestSize = Math.min(smallestSize ?? Infinity, out.byteLength);

      if (out.byteLength <= maxBytes) {
        return { buffer: out, contentType: "image/jpeg", sourceDimensions };
      }
    }
  }

  const bestSize = smallestSize ?? buffer.byteLength;
  throw new Error(
    `Browser screenshot could not be reduced below ${(maxBytes / (1024 * 1024)).toFixed(0)}MB (got ${(bestSize / (1024 * 1024)).toFixed(2)}MB)`,
  );
}
