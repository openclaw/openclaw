import { resolveOutboundMediaMaxBytes } from "../../media/configured-max-bytes.js";
import { buildOutboundMediaLoadOptions } from "../../media/load-options.js";
import { HostReadMediaTypeError } from "../../media/local-media-access.js";
import { sentMediaDigestScope } from "../../media/sent-media-digests.js";
import { loadWebMediaRaw, resolveWebMediaSourceReadCap } from "../../media/web-media.js";
import { channelUploadsLocalMedia } from "./deliver-channel.js";
import type { InternalDeliverOutboundPayloadsParams } from "./deliver-contracts.js";
import {
  collectPayloadMediaSources,
  resolveOutboundMediaAccessForSend,
} from "./deliver-payload.js";
import { isSpoolableSource } from "./delivery-queue-media-spool.js";

export async function refusedMediaStopsDelivery(
  params: InternalDeliverOutboundPayloadsParams,
): Promise<boolean> {
  return (
    (params.bestEffort !== true || params.payloads.length === 1) &&
    (await channelUploadsLocalMedia({
      cfg: params.cfg,
      agentId: params.session?.agentId,
      channel: params.channel,
    }))
  );
}

export async function preflightUnqueuedOutboundMedia(
  params: InternalDeliverOutboundPayloadsParams,
): Promise<void> {
  const sources = collectPayloadMediaSources(params.payloads);
  const localSources = new Set(sources.filter(isSpoolableSource));
  if (localSources.size === 0) {
    return;
  }
  const mediaAccess = resolveOutboundMediaAccessForSend(params, sources);
  if (!mediaAccess.readFile || !(await refusedMediaStopsDelivery(params))) {
    return;
  }
  const maxBytes = resolveWebMediaSourceReadCap(resolveOutboundMediaMaxBytes(params));
  for (const source of localSources) {
    try {
      await sentMediaDigestScope.exit(() =>
        loadWebMediaRaw(source, buildOutboundMediaLoadOptions({ mediaAccess, maxBytes })),
      );
    } catch (error) {
      if (error instanceof HostReadMediaTypeError) {
        throw error;
      }
    }
  }
}
