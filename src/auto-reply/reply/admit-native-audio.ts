import type { OpenClawConfig } from "../../config/types.js";
import { resolveScopeDecision } from "../../media-understanding/resolve.js";
import {
  asOrdinaryAudioUpload,
  ORIGINAL_AUDIO_FACT,
  type MediaFact,
} from "../../media/media-facts.js";
import { buildInboundMediaNoteProjection } from "../media-note.js";
import type { MsgContext } from "../templating.js";
import type { FollowupRunPayload } from "./queue/followup-run-payload.types.js";

export function admitNativeAudio(media: MediaFact[], cfg: OpenClawConfig, ctx: MsgContext) {
  const audio = cfg.tools?.media?.audio;
  const mode = audio?.native;
  const allowed =
    mode && mode !== "off" && resolveScopeDecision({ scope: audio.scope, ctx }) === "allow";
  return media.map((fact) => {
    if (!fact.audioTurnOnly || !fact.nativeAudio) {
      return fact;
    }
    if (
      allowed &&
      (fact.replyTarget === true ||
        (mode === "all" && fact.replyTarget === undefined && fact.source !== "quote"))
    ) {
      return fact;
    }
    return fact[ORIGINAL_AUDIO_FACT] ?? asOrdinaryAudioUpload(fact);
  });
}

export function admitQueuedAudio(
  queued: Pick<FollowupRunPayload, "media" | "prompt" | "transcriptPrompt">,
  cfg: OpenClawConfig,
  ctx: MsgContext,
) {
  const media = queued.media;
  if (!media?.some((fact) => fact.audioTurnOnly)) {
    return;
  }
  const admitted = admitNativeAudio(media, cfg, ctx);
  queued.media = admitted;
  const restored = admitted.filter((fact, i) => fact !== media[i]);
  if (restored.length === 0) {
    return;
  }
  const note = buildInboundMediaNoteProjection({ media: restored }).text;
  if (note) {
    queued.prompt = [note, queued.prompt].filter(Boolean).join("\n");
    if (queued.transcriptPrompt !== undefined) {
      queued.transcriptPrompt = [note, queued.transcriptPrompt].filter(Boolean).join("\n");
    }
  }
}
