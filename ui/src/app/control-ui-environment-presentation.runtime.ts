import type { AgentTabIconShape } from "../../../packages/gateway-protocol/src/schema/tab-icon.ts";
import {
  CONTROL_UI_ENVIRONMENT_ATTRIBUTE,
  type ControlUiEnvironment,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { getOrCreatePromise } from "../../../src/shared/lazy-promise.js";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import { neutralMarkSvg } from "../components/neutral-mark-svg.ts";
import { controlUiDocumentHead } from "./control-ui-document-head.ts";
import { applyControlUiOperatorSeamColor } from "./control-ui-presentation.ts";
import { currentThemeBranding } from "./theme-branding.ts";

let environmentStripe: HTMLElement | undefined;

export function applyControlUiPresentation(params: {
  environment: ControlUiEnvironment | null;
  seamColor?: string;
}): void {
  invalidateControlUiFaviconPalette();
  applyControlUiOperatorSeamColor(params.seamColor);
  const root = document.documentElement;
  const environment = params.environment;
  if (!environment) {
    const previous = root.getAttribute(CONTROL_UI_ENVIRONMENT_ATTRIBUTE);
    if (previous) {
      const previousEnvironment: ControlUiEnvironment = JSON.parse(previous);
      const suffix = ` · ${previousEnvironment.label}`;
      if (document.title.endsWith(suffix)) {
        document.title = document.title.slice(0, -suffix.length);
      }
    }
    root.removeAttribute(CONTROL_UI_ENVIRONMENT_ATTRIBUTE);
    root.style.removeProperty("--control-ui-environment-color");
    root.style.removeProperty("--control-ui-environment-ink");
    environmentStripe?.remove();
    environmentStripe = undefined;
    syncControlUiFavicon();
    return;
  }
  root.setAttribute(CONTROL_UI_ENVIRONMENT_ATTRIBUTE, JSON.stringify(environment));
  root.style.setProperty(
    "--control-ui-environment-color",
    `var(--control-ui-environment-${environment.color})`,
  );
  root.style.setProperty(
    "--control-ui-environment-ink",
    `var(--control-ui-environment-${environment.color}-ink)`,
  );
  if (!environmentStripe?.isConnected) {
    environmentStripe = document.createElement("div");
    environmentStripe.className = "control-ui-environment-stripe";
    environmentStripe.setAttribute("aria-hidden", "true");
    document.body.prepend(environmentStripe);
  }
  if (!document.title.endsWith(` · ${environment.label}`)) {
    document.title = `${document.title} · ${environment.label}`;
  }

  syncControlUiFavicon();
}

type ControlUiFaviconStatus = "attention" | "working" | "done" | "disconnected" | "idle";

let faviconStatus: ControlUiFaviconStatus = "idle";
let faviconImage: HTMLImageElement | null = null;
let faviconShape: AgentTabIconShape = "square";
let personalPreview: string | null = null;
let touchSource: HTMLImageElement | string | null = null;
let touchRequest = 0;
let iconPreviews: Readonly<{ favicon: string | null; appleTouch: string | null }> = {
  favicon: null,
  appleTouch: null,
};
const previewChanges = createChangeListeners();

export const controlUiIconPreviews = {
  read: () => iconPreviews,
  subscribe: previewChanges.subscribe,
};

/** Decoded personal artwork is always rasterized here, including when idle. */
export function applyControlUiFaviconImage(
  image: HTMLImageElement | null,
  shape: AgentTabIconShape = "square",
): void {
  if (faviconImage === image && faviconShape === shape) {
    return;
  }
  try {
    personalPreview = image ? rasterizeFavicon(image, shape, [], "") : null;
  } catch (error) {
    // A cross-origin or unreadable image must not retire the shipped fallback.
    console.warn("[openclaw] favicon artwork could not be composed", error);
    personalPreview = null;
  }
  faviconImage = personalPreview ? image : null;
  faviconShape = personalPreview ? shape : "square";
  // Decoded personal images never enter the cached default-source loader.
  syncControlUiFavicon();
}
let faviconPalette: ReturnType<typeof resolveFaviconPalette> | undefined;
const faviconSources = new Map<string, Promise<FaviconSource>>();
const faviconRequests = new WeakMap<
  HTMLLinkElement,
  { signature: string; image: HTMLImageElement | null }
>();

export function invalidateControlUiFaviconPalette(): void {
  faviconPalette = undefined;
}

export function applyControlUiFaviconStatus(status: ControlUiFaviconStatus): void {
  if (faviconStatus !== status) {
    faviconStatus = status;
    invalidateControlUiFaviconPalette();
  }
  syncControlUiFavicon();
}

function restoreFavicon(icon: HTMLLinkElement, original: [string | null, string | null]) {
  for (const [attribute, value] of [
    ["href", original[0]],
    ["type", original[1]],
  ] as const) {
    if (value === null) {
      icon.removeAttribute(attribute);
    } else {
      icon.setAttribute(attribute, value);
    }
  }
}

function resolveFaviconPalette() {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const environmentValue = root.getAttribute(CONTROL_UI_ENVIRONMENT_ATTRIBUTE);
  const environment: ControlUiEnvironment | null = environmentValue
    ? JSON.parse(environmentValue)
    : null;
  const environmentColor = environment
    ? style.getPropertyValue(`--control-ui-environment-${environment.color}`).trim()
    : "";
  const artwork =
    currentThemeBranding().brandIcon !== "claw"
      ? neutralMarkSvg({
          fill: style.getPropertyValue("--primary").trim(),
          glyph: style.getPropertyValue("--primary-foreground").trim(),
        })
      : null;
  const baseSvg = artwork ? `data:image/svg+xml,${encodeURIComponent(artwork)}` : null;
  const light = root.dataset.themeMode === "light";
  const token = {
    attention: light ? "--session-color-orange" : "--warn",
    working: light ? "--info" : "--accent",
    done: "--ok",
    disconnected: "--muted",
    idle: "",
  }[faviconStatus];
  const color = token ? style.getPropertyValue(token).trim() : "";
  const ring = style.getPropertyValue("--bg").trim();
  return { baseSvg, environmentColor, color, ring };
}

export function controlUiFaviconBaseSvg(): string | null {
  return (faviconPalette ??= resolveFaviconPalette()).baseSvg;
}

export function syncControlUiFavicon(): void {
  const { baseSvg, environmentColor, color, ring } = (faviconPalette ??= resolveFaviconPalette());
  syncIconPreviews(baseSvg, environmentColor);
  if (!environmentColor && !color) {
    faviconSources.clear();
  }
  for (const icon of controlUiDocumentHead().favicons) {
    if (!faviconImage && !baseSvg && !environmentColor && !color) {
      faviconRequests.delete(icon);
      if (icon.dataset.openclawOriginalFavicon) {
        restoreFavicon(icon, JSON.parse(icon.dataset.openclawOriginalFavicon));
        delete icon.dataset.openclawOriginalFavicon;
      }
      continue;
    }
    // Snapshot the site artwork before applying theme branding or indicators.
    icon.dataset.openclawOriginalFavicon ??= JSON.stringify([
      icon.getAttribute("href"),
      icon.getAttribute("type"),
    ]);
    const original: [string | null, string | null] = JSON.parse(
      icon.dataset.openclawOriginalFavicon,
    );
    const image = faviconImage;
    const href = image?.src ?? baseSvg ?? original[0];
    const type = image || baseSvg ? "image/svg+xml" : original[1];
    const shape = image ? faviconShape : "square";
    const signature = JSON.stringify([href, type, environmentColor, color, ring, shape]);
    const previous = faviconRequests.get(icon);
    if (previous?.signature === signature && previous.image === image) {
      continue;
    }
    const request = { signature, image };
    faviconRequests.set(icon, request);
    if (!environmentColor && !color && personalPreview) {
      restoreFavicon(icon, [svgFavicon(personalPreview), "image/svg+xml"]);
      continue;
    }
    if ((!environmentColor && !color && !image) || !href) {
      restoreFavicon(icon, [href, type]);
      continue;
    }
    void composeFavicon(href, type, environmentColor, color, ring, image, shape).then(
      (result) => {
        // Asset decoding may finish after idle, a palette change, or a context teardown.
        if (icon.isConnected && faviconRequests.get(icon) === request) {
          icon.href = result.href;
          icon.type = result.type;
        }
      },
      (error: unknown) => {
        if (faviconRequests.get(icon) === request) {
          faviconRequests.delete(icon);
          if (image) {
            applyControlUiFaviconImage(null);
          } else {
            restoreFavicon(icon, [href, type]);
          }
          console.warn("[openclaw] favicon status could not be composed", error);
        }
      },
    );
  }
}

function publishIconPreviews(favicon: string | null, appleTouch: string | null): void {
  if (iconPreviews.appleTouch !== appleTouch) {
    const touchIcon = controlUiDocumentHead().appleTouchIcon;
    if (touchIcon) {
      touchIcon.link.href = appleTouch ?? touchIcon.defaultHref;
    }
  }
  if (iconPreviews.favicon !== favicon || iconPreviews.appleTouch !== appleTouch) {
    iconPreviews = { favicon, appleTouch };
    previewChanges.publish();
  }
}

function syncIconPreviews(baseSvg: string | null, environmentColor: string): void {
  const favicon = personalPreview ?? baseSvg;
  const source = faviconImage ?? baseSvg ?? (environmentColor || null);
  if (touchSource === source) {
    publishIconPreviews(favicon, iconPreviews.appleTouch);
    return;
  }
  touchSource = source;
  const request = ++touchRequest;
  if (!faviconImage && !baseSvg && environmentColor) {
    publishIconPreviews(favicon, rasterizeAppleTouchIcon(null, environmentColor));
    return;
  }
  if (typeof source === "string") {
    publishIconPreviews(favicon, null);
    const image = new Image();
    image.src = source;
    void image.decode().then(
      () => {
        if (request === touchRequest) {
          publishIconPreviews(iconPreviews.favicon, rasterizeAppleTouchIcon(image));
        }
      },
      () => {}, // Keep the shipped touch icon on a decode failure.
    );
    return;
  }
  publishIconPreviews(favicon, source ? rasterizeAppleTouchIcon(source) : null);
}

type FaviconSource = { svg: Element } | { image: HTMLImageElement };

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

async function loadSource(href: string, type: string | null): Promise<FaviconSource> {
  if (type === "image/svg+xml" || /(?:\.svg(?:[?#]|$)|^data:image\/svg\+xml)/i.test(href)) {
    const response = await fetch(href);
    if (!response.ok) {
      throw new Error(`Favicon loading failed (${response.status})`);
    }
    // Validate the fetched SVG's parser document, which is separate from the application's DOM.
    const parsed = new DOMParser().parseFromString(await response.text(), "image/svg+xml");
    const svg = parsed.documentElement;
    if (
      parsed.querySelector("parsererror") ||
      svg.localName !== "svg" ||
      svg.namespaceURI !== SVG_NAMESPACE
    ) {
      throw new Error("Invalid SVG favicon");
    }
    return { svg };
  }
  const image = new Image();
  image.src = href;
  await image.decode();
  return { image };
}

async function composeFavicon(
  href: string,
  type: string | null,
  environmentColor: string,
  color: string,
  ring: string,
  image: HTMLImageElement | null,
  shape: AgentTabIconShape,
) {
  const dots = [
    { x: 6.5, y: 6.5, radius: 4, color: environmentColor, width: 1.5 },
    { x: 25.5, y: 25.5, radius: 5, color, width: 2 },
  ].filter((dot) => dot.color);
  const source: FaviconSource = image
    ? { image }
    : await getOrCreatePromise(
        faviconSources,
        JSON.stringify([href, type]),
        () => loadSource(href, type),
        { cacheRejections: false },
      );
  if ("svg" in source) {
    const svg = new DOMParser().parseFromString(
      `<svg xmlns="${SVG_NAMESPACE}" viewBox="0 0 32 32" width="32" height="32"/>`,
      "image/svg+xml",
    ).documentElement;
    // Keep SMIL in the favicon document; SVG images cannot load external images.
    const artwork = document.importNode(source.svg, true);
    artwork.setAttribute("x", "0");
    artwork.setAttribute("y", "0");
    artwork.setAttribute("width", "32");
    artwork.setAttribute("height", "32");
    svg.prepend(artwork);
    for (const dot of dots) {
      const circle = svg.ownerDocument.createElementNS(SVG_NAMESPACE, "circle");
      circle.setAttribute("cx", String(dot.x));
      circle.setAttribute("cy", String(dot.y));
      circle.setAttribute("r", String(dot.radius));
      circle.setAttribute("fill", dot.color);
      circle.setAttribute("stroke", ring);
      circle.setAttribute("stroke-width", String(dot.width));
      svg.append(circle);
    }
    return {
      href: `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`,
      type: "image/svg+xml",
    };
  }
  const png = rasterizeFavicon(source.image, shape, dots, ring);
  return image
    ? { href: svgFavicon(png), type: "image/svg+xml" }
    : { href: png, type: "image/png" };
}

function squareCanvas(size: number) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Icon canvas unavailable");
  }
  return { canvas, context };
}

function drawIconArtwork(
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
  size: number,
  cover = false,
) {
  const fit = cover ? Math.max : Math.min;
  const scale = fit(size / image.naturalWidth, size / image.naturalHeight);
  const width = image.naturalWidth * scale;
  const height = image.naturalHeight * scale;
  context.drawImage(image, (size - width) / 2, (size - height) / 2, width, height);
}

function rasterizeAppleTouchIcon(
  image: HTMLImageElement | null,
  background = "#20242c",
): string | null {
  try {
    const size = 180;
    const { canvas, context } = squareCanvas(size);
    // Keep the PNG square and opaque. iOS supplies its own mask.
    context.fillStyle = background;
    context.fillRect(0, 0, size, size);
    if (image) {
      drawIconArtwork(context, image, size);
    }
    return canvas.toDataURL("image/png");
  } catch (error) {
    console.warn("[openclaw] Apple touch icon could not be composed", error);
    return null;
  }
}

function rasterizeFavicon(
  image: HTMLImageElement,
  shape: AgentTabIconShape,
  dots: readonly { x: number; y: number; radius: number; color: string; width: number }[],
  ring: string,
): string {
  const size = 32;
  const { canvas, context } = squareCanvas(size);
  context.save();
  if (shape !== "square") {
    context.beginPath();
    context.roundRect(0, 0, size, size, shape === "circle" ? 16 : 8);
    context.clip();
  }
  drawIconArtwork(context, image, size, shape !== "square");
  context.restore();
  for (const dot of dots) {
    context.beginPath();
    context.arc(dot.x, dot.y, dot.radius, 0, Math.PI * 2);
    context.fillStyle = dot.color;
    context.fill();
    context.strokeStyle = ring;
    context.lineWidth = dot.width;
    context.stroke();
  }
  return canvas.toDataURL("image/png");
}

function svgFavicon(png: string): string {
  // Firefox batches icon candidates and prefers SVG over PNG, even when that
  // SVG was a default briefly restored before the personal image decoded. Keep
  // personal artwork SVG-preferred too; only our rasterized bytes are embedded.
  const svg = `<svg xmlns="${SVG_NAMESPACE}" viewBox="0 0 32 32" width="32" height="32"><image width="32" height="32" href="${png}"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
