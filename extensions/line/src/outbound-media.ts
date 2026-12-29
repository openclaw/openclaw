import type { messagingApi } from "@line/bot-sdk";
import {
  resolveGatewayPublicOrigin,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { getFileExtension, mimeTypeFromFilePath } from "openclaw/plugin-sdk/media-mime";
import type { OutboundMediaLoadOptions } from "openclaw/plugin-sdk/outbound-media";
import { resolvePinnedHostnameWithPolicy, type SsrFPolicy } from "openclaw/plugin-sdk/ssrf-runtime";
import { resolveLineAccount } from "./accounts.js";
import { createLineAttachmentLink } from "./attachment-link.js";
import { isHttpsUrl, isLocalLineMediaSource } from "./media-url.js";
import { resolveLineTextLimit } from "./text-limit.js";
import type { LineOutboundMediaKind } from "./types.js";

type ResolveLineOutboundMediaOpts = {
  cfg?: OpenClawConfig;
  accountId?: string;
  mediaAccess?: OutboundMediaLoadOptions["mediaAccess"];
  textLimit?: number;
  mediaKind?: LineOutboundMediaKind;
  previewImageUrl?: string;
  durationMs?: number;
  trackingId?: string;
};

const LINE_PREVIEW_MAX_BYTES = 1_000_000;

const LINE_OUTBOUND_MEDIA_SSRF_POLICY: SsrFPolicy = {
  allowPrivateNetwork: false,
};

async function validateLineMediaUrl(url: string): Promise<void> {
  const parsed = URL.parse(url);
  if (!parsed) {
    throw new Error("LINE outbound media URL must be a valid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("LINE outbound media URL must use HTTPS");
  }
  if (url.length > 2000) {
    throw new Error(`LINE outbound media URL must be 2000 chars or less (got ${url.length})`);
  }
  await resolvePinnedHostnameWithPolicy(parsed.hostname, {
    policy: LINE_OUTBOUND_MEDIA_SSRF_POLICY,
  });
}

const LINE_MEDIA_KIND_BY_MIME: Readonly<Record<string, LineOutboundMediaKind | undefined>> = {
  "image/jpeg": "image",
  "image/png": "image",
  "video/mp4": "video",
  "audio/mpeg": "audio",
  "audio/x-m4a": "audio",
};

function detectLineMediaKindFromUrl(
  url: string,
): LineOutboundMediaKind | "unsupported" | undefined {
  const mimeType = mimeTypeFromFilePath(url);
  if (mimeType === undefined) {
    return getFileExtension(url) === undefined ? undefined : "unsupported";
  }
  return LINE_MEDIA_KIND_BY_MIME[mimeType] ?? "unsupported";
}

function resolveLineMediaKind(
  url: string,
  opts: ResolveLineOutboundMediaOpts,
  loadedKind?: LineOutboundMediaKind,
): {
  mediaKind: LineOutboundMediaKind | "unsupported";
  kindSource: "declared" | "metadata" | "url" | "fallback";
} {
  if (opts.mediaKind !== undefined) {
    return { mediaKind: opts.mediaKind, kindSource: "declared" };
  }
  if (opts.durationMs !== undefined) {
    return { mediaKind: "audio", kindSource: "metadata" };
  }
  if (opts.trackingId?.trim()) {
    return { mediaKind: "video", kindSource: "metadata" };
  }
  const detected = loadedKind ?? detectLineMediaKindFromUrl(url);
  return detected === undefined
    ? { mediaKind: "image", kindSource: "fallback" }
    : { mediaKind: detected, kindSource: "url" };
}

function isLineUserTarget(target: string): boolean {
  const normalized = target
    .trim()
    .replace(/^line:(group|room|user):/i, "")
    .replace(/^line:/i, "");
  return /^U/i.test(normalized);
}

export async function buildLineMediaMessage(
  mediaUrl: string,
  opts: ResolveLineOutboundMediaOpts,
  target: string,
): Promise<messagingApi.Message> {
  let loadedKind: LineOutboundMediaKind | undefined;
  let needsImagePreview = false;
  const prepareUrl = async (source: string, preview = false): Promise<string> => {
    if (isHttpsUrl(source)) {
      await validateLineMediaUrl(source);
      return source;
    }
    if (!isLocalLineMediaSource(source)) {
      throw new Error("LINE outbound media URL must use HTTPS");
    }
    const cfg = opts.cfg;
    const publicBaseUrl = resolveGatewayPublicOrigin(cfg);
    if (!cfg || !publicBaseUrl || !isHttpsUrl(publicBaseUrl)) {
      throw new Error("LINE local media requires gateway.publicOrigin to be a public HTTPS origin");
    }
    await validateLineMediaUrl(publicBaseUrl);
    const { prepareHostedLineMedia } = await import("./hosted-media.js");
    const account = resolveLineAccount({ cfg, accountId: opts.accountId });
    const maxBytes = (account.config.mediaMaxMb ?? 10) * 1024 * 1024;
    return await prepareHostedLineMedia({
      mediaUrl: source,
      publicBaseUrl,
      maxBytes: preview ? Math.min(maxBytes, LINE_PREVIEW_MAX_BYTES) : maxBytes,
      mediaAccess: opts.mediaAccess,
      validateBeforePersist: ({ contentType, buffer }) => {
        const kind = contentType ? LINE_MEDIA_KIND_BY_MIME[contentType] : undefined;
        if (!kind || (preview && kind !== "image")) {
          throw new Error(
            preview
              ? "LINE video previews require a JPEG or PNG image"
              : "LINE local media must be JPEG, PNG, MP4, MP3, or M4A",
          );
        }
        if (!preview) {
          loadedKind = kind;
          needsImagePreview = kind === "image" && buffer.length > LINE_PREVIEW_MAX_BYTES;
        }
      },
    });
  };
  const trimmedUrl = await prepareUrl(mediaUrl.trim());
  const preview = opts.previewImageUrl?.trim();
  const previewImageUrl = preview ? await prepareUrl(preview, true) : undefined;
  const { mediaKind, kindSource } = resolveLineMediaKind(trimmedUrl, opts, loadedKind);
  const attachmentLink = () =>
    createLineAttachmentLink(
      trimmedUrl,
      opts.textLimit ?? resolveLineTextLimit({ cfg: opts.cfg ?? {}, accountId: opts.accountId }),
    );
  switch (mediaKind) {
    case "unsupported":
      return attachmentLink();
    case "video": {
      if (previewImageUrl) {
        return {
          type: "video",
          originalContentUrl: trimmedUrl,
          previewImageUrl,
          ...(isLineUserTarget(target) && opts.trackingId ? { trackingId: opts.trackingId } : {}),
        };
      }
      if (kindSource !== "url") {
        throw new Error("LINE video messages require previewImageUrl to reference an image URL");
      }
      return attachmentLink();
    }
    case "audio":
      return {
        type: "audio",
        originalContentUrl: trimmedUrl,
        duration: opts.durationMs ?? 60000,
      };
    default:
      return {
        type: "image",
        originalContentUrl: trimmedUrl,
        previewImageUrl:
          previewImageUrl ||
          (needsImagePreview ? await prepareUrl(mediaUrl.trim(), true) : trimmedUrl),
      };
  }
}
