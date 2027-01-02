import { normalizeMimeType } from "@openclaw/media-core/mime";
import { isMeaningfulMediaFact, normalizeMediaFacts } from "../../media/media-facts.js";
import type { RuntimeMsgContext as MsgContext } from "../templating.js";

type InboundMediaContext = Pick<MsgContext, "media"> & {
  Body?: unknown;
  StickerMediaIncluded?: unknown;
  SkipStickerMediaUnderstanding?: unknown;
  Sticker?: unknown;
};

function meaningfulMedia(ctx: InboundMediaContext) {
  return normalizeMediaFacts(ctx.media).filter(isMeaningfulMediaFact);
}

export function hasInboundMedia(ctx: InboundMediaContext): boolean {
  return Boolean(ctx.StickerMediaIncluded || ctx.Sticker || meaningfulMedia(ctx).length > 0);
}

export function hasInboundMediaForUnderstanding(ctx: InboundMediaContext): boolean {
  if (!ctx.SkipStickerMediaUnderstanding) {
    return hasInboundMedia(ctx);
  }
  return meaningfulMedia(ctx).length > 1;
}

export function hasInboundAudio(ctx: InboundMediaContext): boolean {
  const isAudio = (type: string | undefined) =>
    type === "audio" || type?.startsWith("audio/") === true;
  return normalizeMediaFacts(ctx.media).some(
    (media) => media.kind === "audio" || isAudio(normalizeMimeType(media.contentType)),
  );
}
