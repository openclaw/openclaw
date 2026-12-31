import {
  CHAT_IMAGE_RENDITION_VERSION,
  type ChatImageRenditionWidth,
} from "../../../../../src/shared/chat-image-renditions.js";
import { normalizeBasePath } from "../../../app-route-paths.ts";
import {
  buildAssistantMediaUrl,
  type AssistantMediaContext,
} from "../../../app/assistant-media.ts";

export function buildChatMediaFetchHeaders(authToken: string | null | undefined): Headers {
  const headers = new Headers();
  const token = authToken?.trim();
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return headers;
}

export function isLocalAssistantAttachmentSource(source: string): boolean {
  const trimmed = source.trim();
  if (/^\/(?:__openclaw__|media|api\/chat\/media\/outgoing)\//.test(trimmed)) {
    return false;
  }
  return (
    isCanonicalInboundMediaSource(trimmed) ||
    /^file:/iu.test(trimmed) ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    (Boolean(trimmed) && !/^[a-z][a-z0-9+.-]*:/iu.test(trimmed))
  );
}

export function isCanonicalInboundMediaSource(source: string): boolean {
  const match = /^media:\/\/inbound\/([^/?#]+)$/i.exec(source.trim());
  if (!match?.[1]) {
    return false;
  }
  try {
    const id = decodeURIComponent(match[1]);
    return (
      id !== "." && id !== ".." && !id.includes("/") && !id.includes("\\") && !id.includes("\0")
    );
  } catch {
    return false;
  }
}

export function buildAssistantAttachmentUrl(
  source: string,
  resourceBasePath?: string,
  mediaTicket?: string | null,
  context?: AssistantMediaContext,
  filename?: string,
  variant?: "thumbnail",
  previewWidth: ChatImageRenditionWidth = 960,
): string {
  if (!isLocalAssistantAttachmentSource(source)) {
    return source;
  }
  const url = buildAssistantMediaUrl(source, resourceBasePath, mediaTicket, context, filename);
  return variant === "thumbnail" && isCanonicalInboundMediaSource(source)
    ? `${url}&variant=thumbnail&width=${previewWidth}&v=${CHAT_IMAGE_RENDITION_VERSION}`
    : url;
}

export function applyResourceBasePath(
  source: string,
  resourceBasePath: string | undefined,
): string {
  if (!source.startsWith("/") || source.startsWith("//")) {
    return source;
  }
  try {
    const parsed = new URL(source, window.location.origin);
    const basePath = normalizeBasePath(resourceBasePath ?? "");
    const pathname =
      basePath && parsed.pathname !== basePath && !parsed.pathname.startsWith(`${basePath}/`)
        ? `${basePath}${parsed.pathname}`
        : parsed.pathname;
    return `${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return source;
  }
}

export function buildManagedOutgoingImageVariantUrl(
  source: string,
  variant: "full" | "thumbnail",
  resourceBasePath?: string,
  previewWidth: ChatImageRenditionWidth = 960,
): string {
  try {
    const parsed = new URL(source, window.location.origin);
    parsed.pathname = parsed.pathname.replace(/\/(?:full|thumbnail)$/u, `/${variant}`);
    if (variant === "thumbnail") {
      parsed.searchParams.set("v", CHAT_IMAGE_RENDITION_VERSION);
      parsed.searchParams.set("width", String(previewWidth));
    }
    if (/^https?:\/\//iu.test(source)) {
      return parsed.href;
    }
    return applyResourceBasePath(
      `${parsed.pathname}${parsed.search}${parsed.hash}`,
      resourceBasePath,
    );
  } catch {
    return source.replace(/\/(?:full|thumbnail)(?=$|[?#])/u, `/${variant}`);
  }
}
