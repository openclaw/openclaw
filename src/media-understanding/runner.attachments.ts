import path from "node:path";
import { mergeInboundPathRoots } from "@openclaw/media-core/inbound-path-policy";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import { resolveChannelInboundAttachmentRoots } from "../media/channel-inbound-roots.js";
import { getSessionSafeDefaultMediaLocalRoots } from "../media/local-roots.js";
import { normalizeMediaFacts } from "../media/media-facts.js";
import { MediaAttachmentCache, type MediaAttachmentCacheOptions } from "./attachments.cache.js";
import { normalizeAttachments } from "./attachments.normalize.js";
import type { MediaAttachment } from "./types.js";

export function normalizeMediaAttachments(ctx: MsgContext): MediaAttachment[] {
  const attachments = normalizeAttachments(ctx.media);
  return ctx.SkipStickerMediaUnderstanding
    ? attachments.filter((attachment) => attachment.index !== 0)
    : attachments;
}

export function createMediaAttachmentCache(
  attachments: MediaAttachment[],
  options?: MediaAttachmentCacheOptions,
): MediaAttachmentCache {
  return new MediaAttachmentCache(attachments, options);
}

export function createScopedMediaAttachmentCache(
  attachments: MediaAttachment[],
  params: Parameters<typeof resolveMediaAttachmentLocalRoots>[0],
): MediaAttachmentCache {
  return createMediaAttachmentCache(attachments, {
    localPathRoots: resolveMediaAttachmentLocalRoots(params),
    includeDefaultLocalPathRoots: false,
    ssrfPolicy: params.cfg.tools?.web?.fetch?.ssrfPolicy,
    workspaceDir: params.workspaceDir,
  });
}

export function resolveMediaAttachmentLocalRoots(params: {
  cfg: OpenClawConfig;
  ctx: MsgContext;
  workspaceDir?: string;
}): readonly string[] {
  const workspaceDirs = normalizeMediaFacts(params.ctx.media).flatMap((fact) =>
    fact.workspaceDir ? [path.resolve(fact.workspaceDir)] : [],
  );
  return mergeInboundPathRoots(
    getSessionSafeDefaultMediaLocalRoots(params.workspaceDir),
    workspaceDirs,
    params.workspaceDir ? [path.resolve(params.workspaceDir)] : undefined,
    resolveChannelInboundAttachmentRoots(params),
  );
}
