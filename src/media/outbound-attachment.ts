import { rm } from "node:fs/promises";
import { maxBytesForKind } from "@openclaw/media-core/constants";
import { detectMime, kindFromMime } from "@openclaw/media-core/mime";
import { buildOutboundMediaLoadOptions, type OutboundMediaAccess } from "./load-options.js";
import { saveMediaBuffer } from "./store.js";

export async function resolveOutboundAttachmentFromUrl(
  mediaUrl: string,
  maxBytes: number | undefined,
  options?: {
    mediaAccess?: OutboundMediaAccess;
    localRoots?: readonly string[];
    readFile?: (filePath: string) => Promise<Buffer>;
    sourceRoot?: string;
    htmlPublication?: "explicit";
  },
): Promise<{ path: string; contentType?: string }> {
  return stageOutboundAttachmentFromUrl(mediaUrl, maxBytes, options);
}

export async function stageOutboundAttachmentFromUrl(
  mediaUrl: string,
  maxBytes: number | undefined,
  options: Parameters<typeof resolveOutboundAttachmentFromUrl>[2],
  forceDocument = false,
): Promise<{ path: string; contentType?: string }> {
  const { loadWebMedia, markTrustedGeneratedHtmlPath } = await import("./web-media.js");
  const media = await loadWebMedia(mediaUrl, {
    ...buildOutboundMediaLoadOptions({
      maxBytes,
      mediaAccess: options?.mediaAccess,
      optimizeImages: forceDocument ? false : undefined,
      mediaLocalRoots: options?.localRoots,
      mediaReadFile: options?.readFile,
    }),
    htmlPublication: options?.htmlPublication,
    sourceRoot: options?.sourceRoot,
  });
  const saved = await saveMediaBuffer(
    media.buffer,
    media.contentType ?? undefined,
    "outbound",
    maxBytes ?? maxBytesForKind(media.kind ?? "document"),
    media.fileName,
  );
  if (media.trustedGeneratedHtmlSource) {
    try {
      await markTrustedGeneratedHtmlPath(saved.path, media.buffer);
    } catch (error) {
      await rm(saved.path, { force: true }).catch(() => {});
      throw error;
    }
  }
  return { path: saved.path, contentType: saved.contentType };
}

export async function resolveOutboundAttachmentFromBuffer(
  buffer: Buffer,
  maxBytes: number | undefined,
  options?: {
    contentType?: string;
    filename?: string;
    assertCommitAllowed?: () => void;
  },
): Promise<{ path: string; contentType?: string }> {
  const contentType =
    options?.contentType ??
    (maxBytes === undefined
      ? await detectMime({ buffer, filePath: options?.filename })
      : undefined);
  const saved = await saveMediaBuffer(
    buffer,
    contentType,
    "outbound",
    maxBytes ?? maxBytesForKind(kindFromMime(contentType) ?? "document"),
    options?.filename,
    undefined,
    options?.assertCommitAllowed ? { assertCommitAllowed: options.assertCommitAllowed } : undefined,
  );
  return { path: saved.path, contentType: saved.contentType };
}
