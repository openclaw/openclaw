import type { OpenClawConfig } from "../../config/types.js";
import { resolveScopeDecision } from "../../media-understanding/resolve.js";
import { asOrdinaryAudioUpload, type MediaFact } from "../../media/media-facts.js";
import type { MsgContext } from "../templating.js";

// Preparation can precede admission by an entire queued turn. Never promote
// ordinary uploads here, or remove slots referenced by the image layout.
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
    return asOrdinaryAudioUpload(fact);
  });
}
