import {
  buildImageResizeSideGrid,
  getImageMetadata,
  IMAGE_REDUCE_QUALITY_STEPS,
  resizeToJpeg,
} from "openclaw/plugin-sdk/media-runtime";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import type { CdpProtocolSend } from "./cdp-ax.js";
import type { AnnotationItem } from "./screenshot-annotate.js";

export type ScreenshotCapture = {
  closedSelectMenuId?: string;
  buffer: Buffer;
  viewport?: ScreenshotViewport;
  labels?: number;
  skipped?: number;
  truncated?: boolean;
  annotations?: AnnotationItem[];
};

export const DEFAULT_BROWSER_SCREENSHOT_MAX_SIDE = 2000;
export const DEFAULT_BROWSER_SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024;

export type ScreenshotViewport = { width: number; height: number };

type ScreenshotLayoutMetrics = {
  cssLayoutViewport: { clientWidth: number; clientHeight: number };
  cssVisualViewport: {
    clientWidth: number;
    clientHeight: number;
    scale: number;
    zoom?: number;
    offsetX: number;
    offsetY: number;
  };
};

// Compare browser-owned layout/visual bounds, not page-overridable globals.
// A scale-one mobile page can still have a layout wider than its visible capture.
export async function probeScreenshotViewport(
  send: CdpProtocolSend,
  captureViewport?: ScreenshotViewport,
  layoutMetrics?: ScreenshotLayoutMetrics,
): Promise<unknown> {
  const observedMetrics = layoutMetrics ?? (await send("Page.getLayoutMetrics"));
  // SAFETY: Page.getLayoutMetrics returns the browser-owned CDP schema, not page JavaScript.
  const metrics = observedMetrics as ScreenshotLayoutMetrics;
  const layout = metrics.cssLayoutViewport;
  const visual = metrics.cssVisualViewport;
  if (
    visual.scale !== 1 ||
    visual.zoom !== 1 ||
    visual.offsetX !== 0 ||
    visual.offsetY !== 0 ||
    layout.clientWidth !== visual.clientWidth ||
    layout.clientHeight !== visual.clientHeight
  ) {
    return undefined;
  }
  if (captureViewport) {
    return captureViewport;
  }
  // Native captures include scrollbars, unlike protocol clientWidth/clientHeight.
  // An isolated world supplies the native inner dimensions without page overrides.
  // SAFETY: This is the native Page.getFrameTree response; unavailable frames reject the optional probe.
  const { frameTree } = (await send("Page.getFrameTree")) as {
    frameTree: { frame: { id: string } };
  };
  const world = await send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "openclaw-screenshot-viewport",
  });
  // SAFETY: CDP supplies this context ID; validate it below before selecting an execution world.
  const { executionContextId } = world as { executionContextId: number };
  if (!Number.isInteger(executionContextId) || executionContextId <= 0) {
    return undefined;
  }
  const evaluated = await send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: "({ width: innerWidth, height: innerHeight })",
    returnByValue: true,
    timeout: 1_000,
  });
  // SAFETY: Runtime.evaluate returns a CDP RemoteObject; its by-value payload stays unknown until validated.
  const result = evaluated as { result?: { value?: unknown } };
  return result.result?.value;
}

// Geometry is optional: a busy or non-scriptable page must still be capturable.
export async function readScreenshotViewport(
  probe: Promise<unknown>,
): Promise<ScreenshotViewport | undefined> {
  const value = await withTimeout(probe, 1_000, {
    createError: () => new Error("Screenshot viewport unavailable"),
  }).catch(() => null);
  if (!value || typeof value !== "object") {
    return undefined;
  }
  // SAFETY: The null/object guard precedes these plain protocol-record reads; dimensions are validated next.
  const { width, height } = value as Record<string, unknown>;
  // Only finite positive dimensions belong in the model-visible hint.
  return typeof width === "number" &&
    Number.isFinite(width) &&
    width > 0 &&
    typeof height === "number" &&
    Number.isFinite(height) &&
    height > 0
    ? { width, height }
    : undefined;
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
  const maxSide = Math.max(1, Math.round(opts?.maxSide ?? DEFAULT_BROWSER_SCREENSHOT_MAX_SIDE));
  const maxBytes = DEFAULT_BROWSER_SCREENSHOT_MAX_BYTES;

  const meta = await getImageMetadata(buffer);
  const width = meta?.width ?? 0;
  const height = meta?.height ?? 0;
  const maxDim = Math.max(width, height);

  if (buffer.byteLength <= maxBytes && (maxDim === 0 || (width <= maxSide && height <= maxSide))) {
    return { buffer, sourceDimensions: meta };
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
        return { buffer: out, contentType: "image/jpeg", sourceDimensions: meta };
      }
    }
  }

  const bestSize = smallestSize ?? buffer.byteLength;
  throw new Error(
    `Browser screenshot could not be reduced below ${(maxBytes / (1024 * 1024)).toFixed(0)}MB (got ${(bestSize / (1024 * 1024)).toFixed(2)}MB)`,
  );
}
