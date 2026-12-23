import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { t } from "../../i18n/index.ts";
import { registerBrowserEnglish } from "../../i18n/locales/en-browser.ts";
import { BROWSER_ANNOTATION_EVENT } from "./browser-annotation-event.ts";
import type { BrowserInspectedNode } from "./browser-client.ts";
import type { BrowserTabTarget } from "./browser-target.ts";

registerBrowserEnglish();

type AnnotationPoint = { x: number; y: number };

export type AnnotationStroke = { points: AnnotationPoint[] };

export type AnnotationRegion = { x: number; y: number; width: number; height: number };

export type BrowserAnnotationDraft = {
  modelContext: string;
  card: {
    title: string;
    displayUrl: string;
    markedRegionCount: number;
    inspectedElement: boolean;
  };
  dataUrl: string;
  fileName: string;
};

export type BrowserAnnotationDispatchResult = "accepted" | "rejected" | "unhandled";
export type BrowserAnnotationEvent = CustomEvent<BrowserAnnotationDraft> & {
  rejection?: "limit";
};

export function dispatchBrowserAnnotation(
  draft: BrowserAnnotationDraft,
): BrowserAnnotationDispatchResult {
  const event = new CustomEvent<BrowserAnnotationDraft>(BROWSER_ANNOTATION_EVENT, {
    detail: draft,
    cancelable: true,
  }) as BrowserAnnotationEvent;
  window.dispatchEvent(event);
  return event.defaultPrevented ? "accepted" : event.rejection ? "rejected" : "unhandled";
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function strokeBoundingRegion(stroke: AnnotationStroke): AnnotationRegion | null {
  if (stroke.points.length === 0) {
    return null;
  }
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const point of stroke.points) {
    minX = Math.min(minX, clamp01(point.x));
    minY = Math.min(minY, clamp01(point.y));
    maxX = Math.max(maxX, clamp01(point.x));
    maxY = Math.max(maxY, clamp01(point.y));
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function percent(value: number): string {
  return String(Math.round(clamp01(value) * 100));
}

function sanitizePageText(value: string, maxLength: number): string {
  return truncateUtf16Safe(value.replace(/\s+/g, " ").trim(), maxLength);
}

const ANNOTATION_TITLE_MAX_LENGTH = 80;
const ANNOTATION_CONTEXT_URL_MAX_LENGTH = 500;
const ANNOTATION_DISPLAY_URL_MAX_LENGTH = 160;

function sanitizeSelectorToken(value: string): string {
  return value.replace(/[^\w-]/g, "").slice(0, 40);
}

function describeInspectedNode(node: BrowserInspectedNode): string {
  const classes = node.classes
    .slice(0, 3)
    .map((cls) => sanitizeSelectorToken(cls))
    .filter((cls) => cls.length > 0)
    .map((cls) => `.${cls}`)
    .join("");
  const tag = sanitizeSelectorToken(node.tag) || "element";
  const id = sanitizeSelectorToken(node.id);
  const selector = `${tag}${id ? `#${id}` : ""}${classes}`;
  const sanitizedName = sanitizePageText(node.name, ANNOTATION_TITLE_MAX_LENGTH);
  const name = sanitizedName ? ` "${sanitizedName}"` : "";
  const role = node.role ? ` (role=${sanitizePageText(node.role, 40)})` : "";
  return `${selector}${name}${role}`;
}

const MAX_PROMPT_REGIONS = 8;

export function buildBrowserAnnotationContent(params: {
  url: string;
  title: string;
  strokes: AnnotationStroke[];
  element?: BrowserInspectedNode | null;
  browserTab?: BrowserTabTarget;
}): Pick<BrowserAnnotationDraft, "modelContext" | "card"> {
  const normalizedUrl = sanitizePageText(params.url, ANNOTATION_CONTEXT_URL_MAX_LENGTH);
  const parsedUrl = URL.parse(normalizedUrl);
  let url = normalizedUrl;
  if (!parsedUrl) {
    url = normalizedUrl.replace(/^([a-z][a-z\d+.-]*:\/\/)[^/?#\s]*@/i, "$1");
  } else if (parsedUrl.username || parsedUrl.password) {
    parsedUrl.username = "";
    parsedUrl.password = "";
    url = truncateUtf16Safe(parsedUrl.href, ANNOTATION_CONTEXT_URL_MAX_LENGTH);
  }
  const title = sanitizePageText(params.title, ANNOTATION_TITLE_MAX_LENGTH);
  const hostname = URL.parse(url)?.hostname;
  const displayUrl = hostname
    ? sanitizePageText(hostname, ANNOTATION_DISPLAY_URL_MAX_LENGTH)
    : truncateUtf16Safe(url, ANNOTATION_DISPLAY_URL_MAX_LENGTH);
  const regions = params.strokes.flatMap((stroke) => strokeBoundingRegion(stroke) ?? []);
  const element = params.element
    ? {
        descriptor: describeInspectedNode(params.element),
        width: String(Math.round(params.element.rect.width)),
        height: String(Math.round(params.element.rect.height)),
        x: String(Math.round(params.element.rect.x)),
        y: String(Math.round(params.element.rect.y)),
      }
    : null;
  const lines: string[] = [
    title
      ? t("browser.annotatePrompt.introTitled", { url, title })
      : t("browser.annotatePrompt.introUntitled", { url }),
  ];
  if (params.browserTab) {
    lines.push(
      t("browser.annotatePrompt.browserTarget", { target: JSON.stringify(params.browserTab) }),
    );
  }
  regions.slice(0, MAX_PROMPT_REGIONS).forEach((region, index) => {
    lines.push(
      t("browser.annotatePrompt.region", {
        index: String(index + 1),
        x: percent(region.x + region.width / 2),
        y: percent(region.y + region.height / 2),
        width: percent(region.width),
        height: percent(region.height),
      }),
    );
  });
  if (regions.length > MAX_PROMPT_REGIONS) {
    lines.push(
      t("browser.annotatePrompt.moreRegions", {
        count: String(regions.length - MAX_PROMPT_REGIONS),
      }),
    );
  }
  if (element) {
    lines.push(t("browser.annotatePrompt.elementDetail", element));
  }
  lines.push(t("browser.annotatePrompt.outro"));
  return {
    modelContext: lines.join("\n"),
    card: {
      title: title || truncateUtf16Safe(displayUrl, ANNOTATION_TITLE_MAX_LENGTH),
      displayUrl,
      markedRegionCount: regions.length,
      inspectedElement: element !== null,
    },
  };
}

const ANNOTATION_STROKE_COLOR = "#e0442d";

export function paintAnnotations(
  ctx: CanvasRenderingContext2D,
  params: {
    width: number;
    height: number;
    strokes: AnnotationStroke[];
    highlight?: AnnotationRegion | null;
  },
): void {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = ANNOTATION_STROKE_COLOR;
  ctx.lineWidth = Math.max(4, Math.round(params.width * 0.005));
  for (const stroke of params.strokes) {
    if (stroke.points.length === 0) {
      continue;
    }
    ctx.beginPath();
    stroke.points.forEach((point, index) => {
      const x = clamp01(point.x) * params.width;
      const y = clamp01(point.y) * params.height;
      if (index === 0) {
        ctx.moveTo(x, y);
        if (stroke.points.length === 1) {
          ctx.lineTo(x + 0.1, y);
        }
      } else {
        ctx.lineTo(x, y);
      }
    });
    ctx.stroke();
  }
  if (params.highlight) {
    const { x, y, width, height } = params.highlight;
    ctx.strokeRect(
      clamp01(x) * params.width,
      clamp01(y) * params.height,
      Math.max(2, width * params.width),
      Math.max(2, height * params.height),
    );
  }
}

export function composeAnnotatedImage(
  params: Parameters<typeof paintAnnotations>[1] & { image: CanvasImageSource },
): string {
  const canvas = document.createElement("canvas");
  canvas.width = params.width;
  canvas.height = params.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error(t("browser.errors.canvasUnavailable"));
  }
  ctx.drawImage(params.image, 0, 0, params.width, params.height);
  paintAnnotations(ctx, params);
  return canvas.toDataURL("image/png");
}
