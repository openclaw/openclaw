import type { Message } from "grammy/types";
import type { TelegramMediaRef } from "./bot-message-context.js";
import type { TelegramResolvedMedia } from "./message-cache-persistence.js";
import { resolveTelegramInboundMediaUri } from "./prompt-media-path.js";

const HOUR_MS = 60 * 60_000;

export function resolveRetainedTelegramMedia(params: {
  media?: TelegramResolvedMedia;
  sourceMessage: Pick<Message, "document" | "audio" | "video" | "animation">;
  maxBytes: number;
  ttlHours?: number;
}): TelegramMediaRef | undefined {
  const media = params.media;
  if (!media || media.size > params.maxBytes) {
    return undefined;
  }
  if (params.ttlHours !== undefined && media.savedAt + params.ttlHours * HOUR_MS <= Date.now()) {
    return undefined;
  }
  const path = resolveTelegramInboundMediaUri(media.id);
  const fileName =
    params.sourceMessage.document?.file_name ??
    params.sourceMessage.audio?.file_name ??
    params.sourceMessage.video?.file_name ??
    params.sourceMessage.animation?.file_name;
  return path
    ? {
        path,
        kind: media.kind,
        fileUniqueId: media.fileUniqueId,
        ...(media.contentType ? { contentType: media.contentType } : {}),
        ...(fileName ? { fileName } : {}),
        ...(media.stickerMetadata ? { stickerMetadata: media.stickerMetadata } : {}),
      }
    : undefined;
}
