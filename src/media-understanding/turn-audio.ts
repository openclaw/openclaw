import { normalizeMimeType } from "@openclaw/media-core/mime";
import { configuredModelSupportsOgg } from "../agents/model-input.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeMediaFacts, type MediaFact } from "../media/media-facts.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import { selectAttachments } from "./attachments.select.js";
import { resolveScopeDecision } from "./resolve.js";
import { normalizeMediaAttachments } from "./runner.attachments.js";

type TurnAudioGrant = {
  provider: string;
  model: string;
  media: readonly MediaFact[];
  /** The first account that may receive the recordings. */
  account?: { authProfileId: string | undefined };
};

// Held in memory per turn and never recorded, so history and later turns carry no permission.
const grants = new WeakMap<UserTurnTranscriptRecorder, TurnAudioGrant>();

/**
 * Permits the reply model to receive this turn's original Ogg uploads. Only operator config grants
 * this; catalog metadata does not. Transcription and the recorded turn stay unchanged.
 */
export function grantTurnAudio(
  recorder: UserTurnTranscriptRecorder,
  params: { cfg: OpenClawConfig; ctx: MsgContext; provider: string; model: string },
): void {
  const { cfg, ctx, provider, model } = params;
  const audio = cfg.tools?.media?.audio;
  if (
    audio?.enabled === false ||
    resolveScopeDecision({ scope: audio?.scope, ctx }) !== "allow" ||
    !configuredModelSupportsOgg({ cfg, provider, modelId: model })
  ) {
    return;
  }
  const media = normalizeMediaFacts(ctx.media);
  // Transcribed clips stay candidates: the same attachment policy picks the originals to send.
  const { selected } = selectAttachments({
    capability: "audio",
    attachments: normalizeMediaAttachments({
      ...ctx,
      media: media.map((fact) => ({ ...fact, transcribed: false })),
    }),
    policy: audio?.attachments,
  });
  const clips = selected.flatMap(({ index }) => {
    const fact = media[index];
    return fact &&
      fact.source !== "quote" &&
      !fact.hydrationSuppressed &&
      normalizeMimeType(fact.contentType) === "audio/ogg"
      ? [fact]
      : [];
  });
  if (clips.length) {
    grants.set(recorder, { provider, model, media: clips });
  }
}

/** The granted recordings for an attempt on the same reply model and account. */
export function resolveTurnAudio(attempt: {
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  provider: string;
  modelId: string;
  authProfileId?: string;
  model: { api?: string };
}): readonly MediaFact[] | undefined {
  const grant =
    attempt.userTurnTranscriptRecorder && grants.get(attempt.userTurnTranscriptRecorder);
  if (
    !grant ||
    grant.provider !== attempt.provider ||
    grant.model !== attempt.modelId ||
    attempt.model.api !== "openai-responses"
  ) {
    return undefined;
  }
  grant.account ??= { authProfileId: attempt.authProfileId };
  return grant.account.authProfileId === attempt.authProfileId ? grant.media : undefined;
}
