import { normalizeMimeType } from "@openclaw/media-core/mime";
import {
  captureConfiguredRecordingDestination,
  recordingCredentialBinding,
  recordingMatchesAttempt,
  resolveConfiguredOggMode,
} from "../agents/model-input.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeMediaFacts, type MediaFact } from "../media/media-facts.js";
import { getProviderRequestAuth } from "../plugins/provider-auth-authority.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import { selectAttachments } from "./attachments.select.js";
import { resolveScopeDecision } from "./resolve.js";
import { normalizeMediaAttachments } from "./runner.attachments.js";

export type TurnAudio = {
  /** Originals this attempt may receive. */
  send: readonly MediaFact[];
  /** Originals that need a transcript when the attempt does not receive them. */
  transcribe: readonly MediaFact[];
};

type TurnAudioGrant = TurnAudio & {
  ctx: MsgContext;
  provider: string;
  model: string;
  destination: ReturnType<typeof captureConfiguredRecordingDestination>;
  /** The first account that may receive the recordings. */
  account?: { authProfileId: string | undefined };
};

// Held in memory per turn and never recorded, so history and later turns carry no permission.
const grants = new WeakMap<UserTurnTranscriptRecorder, TurnAudioGrant>();
// The reply route that transcription was skipped for.
const deferredTurns = new WeakMap<MsgContext, { provider: string; model: string }>();

/**
 * The turn's Ogg uploads that the operator lets this reply model receive. Only operator config
 * grants this; catalog metadata does not. `complete` means they are every selected audio attachment.
 */
export function selectTurnAudio(params: {
  cfg: OpenClawConfig;
  ctx: MsgContext;
  provider: string;
  model: string;
}) {
  const { cfg, ctx, provider, model } = params;
  const audio = cfg.tools?.media?.audio;
  const mode = resolveConfiguredOggMode({ cfg, provider, modelId: model });
  if (
    !mode ||
    audio?.enabled === false ||
    resolveScopeDecision({ scope: audio?.scope, ctx }) !== "allow"
  ) {
    return undefined;
  }
  const media = normalizeMediaFacts(ctx.media);
  // "original" never adds a recording to its transcript. A transcript that names no attachment
  // could cover any of them.
  if (mode === "original" && ctx.Transcript?.trim() && !media.some((fact) => fact.transcribed)) {
    return undefined;
  }
  // Keep transcribed clips in the selection, so the policy cannot move on to a clip it excluded.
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
      !(mode === "original" && fact.transcribed) &&
      !fact.nativeAudio &&
      fact.source !== "quote" &&
      !fact.hydrationSuppressed &&
      normalizeMimeType(fact.contentType) === "audio/ogg"
      ? [fact]
      : [];
  });
  return { mode, clips, complete: clips.length > 0 && clips.length === selected.length };
}

/** Records that automatic transcription was skipped because this route receives the originals. */
export function deferTurnTranscription(
  ctx: MsgContext,
  route: { provider: string; model: string },
): void {
  deferredTurns.set(ctx, route);
}

/** Binds this turn's recordings to the reply model that the turn starts with. */
export function grantTurnAudio(
  recorder: UserTurnTranscriptRecorder,
  params: {
    cfg: OpenClawConfig;
    ctx: MsgContext;
    agentId: string;
    agentDir: string;
    provider: string;
    model: string;
    authProfileId?: string;
  },
): void {
  const { cfg, ctx, agentId, agentDir, provider, model, authProfileId } = params;
  const permitted = selectTurnAudio(params);
  const send = permitted?.clips ?? [];
  const deferred = deferredTurns.get(params.ctx);
  // Select again for a skipped turn: media staging moves files, and the reply route can change.
  const transcribe = deferred
    ? (selectTurnAudio({ ...params, ...deferred })?.clips ?? [])
    : permitted?.mode === "original"
      ? send
      : [];
  if (send.length || transcribe.length) {
    const destination = send.length
      ? captureConfiguredRecordingDestination({
          config: cfg,
          agentId,
          agentDir,
          provider,
          model,
          profileId: authProfileId,
        }).catch(() => undefined)
      : Promise.resolve(undefined);
    grants.set(recorder, { ctx, provider, model, destination, send, transcribe });
  }
}

/** A turn can wait in the queue. The policy current at its start can only withdraw originals. */
export function admitTurnAudio(
  recorder: UserTurnTranscriptRecorder | undefined,
  cfg: OpenClawConfig,
): void {
  const grant = recorder && grants.get(recorder);
  if (!grant) {
    return;
  }
  const { ctx, provider, model } = grant;
  const allowed = new Set(
    selectTurnAudio({ cfg, ctx, provider, model })?.clips.map((fact) => fact.path ?? fact.url),
  );
  grant.send = grant.send.filter((fact) => allowed.has(fact.path ?? fact.url));
}

/** Text-only steering cannot carry this turn's recording, even alongside a transcript. */
export function turnAudioNeedsOwnExecution(recorder: UserTurnTranscriptRecorder): boolean {
  return grants.has(recorder);
}

export function readOwedTurnAudio(
  recorder: UserTurnTranscriptRecorder | undefined,
): readonly MediaFact[] {
  return (recorder && grants.get(recorder)?.transcribe) || [];
}

/** What an attempt gets: originals only on the same reply model and account. */
export function resolveTurnAudio(attempt: {
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  provider: string;
  modelId: string;
  authProfileId?: string;
  model: { api?: string };
}): TurnAudio | undefined {
  const grant =
    attempt.userTurnTranscriptRecorder && grants.get(attempt.userTurnTranscriptRecorder);
  if (!grant) {
    return undefined;
  }
  let bound =
    grant.send.length > 0 &&
    grant.provider === attempt.provider &&
    grant.model === attempt.modelId &&
    attempt.model.api === "openai-responses";
  if (bound) {
    grant.account ??= { authProfileId: attempt.authProfileId };
    bound = grant.account.authProfileId === attempt.authProfileId;
  }
  const send = bound ? grant.send : [];
  return send.length || grant.transcribe.length
    ? { send, transcribe: grant.transcribe }
    : undefined;
}

export async function resolveApprovedTurnAudio(
  attempt: Parameters<typeof recordingMatchesAttempt>[1] & {
    userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
    resolvedApiKey?: string;
    transportConfig?: OpenClawConfig;
  },
  agentId: string,
): Promise<TurnAudio | undefined> {
  const audio = resolveTurnAudio(attempt);
  const recorder = attempt.userTurnTranscriptRecorder;
  if (!recorder || !audio?.send.length) {
    return audio;
  }
  const destination = await grants.get(recorder)?.destination;
  const approved =
    destination !== undefined &&
    // A runtime token exchange picks the key after this check.
    !getProviderRequestAuth(attempt.model) &&
    destination.credential ===
      recordingCredentialBinding({
        config: attempt.transportConfig ?? attempt.config,
        provider: attempt.provider,
        modelId: attempt.modelId,
        apiKey: attempt.resolvedApiKey,
      }) &&
    (await recordingMatchesAttempt(
      { recorder, revision: destination.revision, queuedRevision: undefined, submitted: false },
      attempt,
      agentId,
    ));
  if (approved) {
    return audio;
  }
  return audio.transcribe.length ? { send: [], transcribe: audio.transcribe } : undefined;
}
