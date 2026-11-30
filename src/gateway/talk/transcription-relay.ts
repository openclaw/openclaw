import { randomUUID } from "node:crypto";
import { parseFiniteNumber as readFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { formatErrorMessage as formatError } from "../../infra/errors.js";
import type { RealtimeTranscriptionProviderPlugin } from "../../plugins/types.js";
import type { RealtimeTranscriptionProviderConfig } from "../../realtime-transcription/provider-types.js";
import type { VocabularyEgress } from "../../realtime-transcription/vocabulary-snapshot.js";
import {
  VocabularyError,
  type EffectiveVocabulary,
} from "../../realtime-transcription/vocabulary-types.js";
import { recordTalkObservabilityEvent } from "../../talk/observability.js";
import {
  type TalkEvent,
  type TalkEventInput,
  type TalkSessionController,
  createTalkSessionController,
} from "../../talk/talk-session-controller.js";
import type { GatewayRequestContext } from "../server-methods/shared-types.js";
import {
  createTalkFileTranscriptionSession,
  type TalkFileTranscriptionConfig,
} from "./file-transcription.js";
import { decodeTalkRelayAudioBase64 } from "./relay-audio-base64.js";
import {
  assertTalkRelaySessionCapacity,
  closeExpiredTalkRelaySessions,
  closeTalkRelaySessionsForConnection,
  requireActiveTalkRelaySession,
} from "./relay-session-lifecycle.js";
import { forgetUnifiedTalkSession, registerTalkConnectionCleanup } from "./session-registry.js";
import { buildOpenAISharedTalkPrompt } from "./vocabulary.js";

const TRANSCRIPTION_SESSION_TTL_MS = 30 * 60 * 1000;
// Realtime transcription websocket owners retain provider sockets for this
// bounded interval so a graceful close can still deliver its final transcript.
const TRANSCRIPTION_PROVIDER_FINAL_DRAIN_MS = 5_000;
const MAX_AUDIO_BASE64_BYTES = 512 * 1024;
const TRANSCRIPTION_EVENT = "talk.event";
const RELAY_INPUT_ENCODING = "g711_ulaw";
const RELAY_INPUT_SAMPLE_RATE_HZ = 8000;

type TalkTranscriptionRelayEventPayload =
  | { type: "ready" }
  | { type: "inputAudio"; byteLength: number }
  | { type: "partial"; text: string }
  | { type: "transcript"; text: string; final: true }
  | { type: "speechStart" }
  | { type: "error"; message: string }
  | { type: "close"; reason: "completed" | "error" };

type TalkTranscriptionRelayEvent = TalkTranscriptionRelayEventPayload & {
  talkEvent?: TalkEvent;
};

type TranscriptionRelaySession = {
  id: string;
  connId: string;
  sessionKey?: string;
  context: GatewayRequestContext;
  assertCurrent: () => void;
  sttSession:
    | ReturnType<RealtimeTranscriptionProviderPlugin["createSession"]>
    | ReturnType<typeof createTalkFileTranscriptionSession>;
  talk: TalkSessionController;
  expiresAtMs: number;
  cleanupTimer: ReturnType<typeof setTimeout>;
  receivedAudio: boolean;
  draining: boolean;
  releaseAuthority?: () => void;
  vocabulary?: VocabularyEgress;
  detachVocabulary?: () => void;
  redactProviderErrors: boolean;
};

type CreateTalkTranscriptionRelaySessionParams = {
  context: GatewayRequestContext;
  connId: string;
  sessionKey?: string;
  assertCurrent: () => void;
  releaseAuthority?: () => void;
  /** Prepared by the vocabulary owner; never accepted as client-supplied authority. */
  vocabulary?: VocabularyEgress;
  sharedVocabulary?: EffectiveVocabulary;
} & (
  | {
      provider: RealtimeTranscriptionProviderPlugin;
      providerConfig: RealtimeTranscriptionProviderConfig;
    }
  | { file: TalkFileTranscriptionConfig }
);

const transcriptionSessions = new Map<string, TranscriptionRelaySession>();

/** Provider failures may echo submitted hints; keep both RPC and event errors private. */
function redactTranscriptionError(error: unknown, redactProviderErrors: boolean): unknown {
  return redactProviderErrors ? new VocabularyError("unavailable") : error;
}

/** Verifies provider config matches the audio format the browser relay emits. */
function assertRelayInputAudioConfig(providerConfig: RealtimeTranscriptionProviderConfig): void {
  const encodingValue =
    providerConfig.encoding ?? providerConfig.audioFormat ?? providerConfig.audio_format;
  // Unknown provider aliases remain provider-owned; reject only known incompatible formats.
  const encoding = typeof encodingValue === "string" ? encodingValue.trim().toLowerCase() : "";
  if (
    [
      "alaw",
      "g711_alaw",
      "g711-alaw",
      "pcm_alaw",
      "pcm",
      "pcm16",
      "linear16",
      "pcm_s16le",
    ].includes(encoding)
  ) {
    throw new Error(
      `Gateway transcription relay requires ${RELAY_INPUT_ENCODING}/${RELAY_INPUT_SAMPLE_RATE_HZ} audio`,
    );
  }

  const sampleRate =
    readFiniteNumber(providerConfig.sampleRate ?? providerConfig.sample_rate) ??
    (typeof encodingValue === "string"
      ? readFiniteNumber(encodingValue.match(/_(\d+)$/)?.[1])
      : undefined);
  if (sampleRate && sampleRate !== RELAY_INPUT_SAMPLE_RATE_HZ) {
    throw new Error(
      `Gateway transcription relay requires ${RELAY_INPUT_ENCODING}/${RELAY_INPUT_SAMPLE_RATE_HZ} audio`,
    );
  }
}

function broadcastToOwner(
  session: Pick<TranscriptionRelaySession, "id" | "context" | "connId" | "talk" | "sessionKey">,
  event: TalkTranscriptionRelayEvent,
  talkEvent?: TalkEventInput,
): void {
  session.context.broadcastToConnIds(
    TRANSCRIPTION_EVENT,
    {
      transcriptionSessionId: session.id,
      ...event,
      ...(talkEvent ? { talkEvent: session.talk.emit(talkEvent) } : {}),
    },
    new Set([session.connId]),
    {
      dropIfSlow: event.type === "inputAudio" || event.type === "partial",
      ...(session.sessionKey ? { sessionKeys: [session.sessionKey] } : {}),
    },
  );
}

function ensureTranscriptionTurn(session: TranscriptionRelaySession): string {
  const turn = session.talk.ensureTurn();
  if (turn.event) {
    broadcastToOwner(session, {
      type: "speechStart",
      talkEvent: turn.event,
    });
  }
  return turn.turnId;
}

function closeTranscriptionSession(
  session: TranscriptionRelaySession,
  reason: "completed" | "error",
): void {
  if (transcriptionSessions.get(session.id) !== session) {
    return;
  }
  transcriptionSessions.delete(session.id);
  forgetUnifiedTalkSession(session.id);
  clearTimeout(session.cleanupTimer);
  session.detachVocabulary?.();
  try {
    if (!session.draining || "finish" in session.sttSession) {
      session.sttSession.close();
    }
  } catch (error) {
    throw redactTranscriptionError(error, session.redactProviderErrors);
  } finally {
    // Provider teardown may throw, but the owner-visible terminal event must
    // still complete so disconnect cleanup cannot leave ambiguous state.
    session.releaseAuthority?.();
    broadcastToOwner(session, {
      type: "close",
      reason,
      talkEvent: session.talk.emit({
        type: "session.closed",
        payload: { reason },
        final: true,
      }),
    });
  }
}

function assertTranscriptionAuthority(session: TranscriptionRelaySession): void {
  try {
    session.assertCurrent();
  } catch (error) {
    closeTranscriptionSession(session, "error");
    throw error;
  }
}

function failTranscriptionSession(session: TranscriptionRelaySession, error: unknown): void {
  if (transcriptionSessions.get(session.id) !== session) {
    return;
  }
  const failure = redactTranscriptionError(error, session.redactProviderErrors);
  const message = failure instanceof Error ? failure.message : String(failure);
  broadcastToOwner(
    session,
    { type: "error", message },
    { type: "session.error", payload: { message }, final: true },
  );
  closeTranscriptionSession(session, "error");
}

/** Releases every transcription relay owned by a disconnected gateway connection. */
function closeTalkTranscriptionRelaySessionsForConnection(connId: string): Promise<void> {
  return closeTalkRelaySessionsForConnection({
    sessions: transcriptionSessions.values(),
    connId,
    closeSession: (session) => closeTranscriptionSession(session, "completed"),
    onCloseError: (error, session) => {
      session.context.logGateway.warn(
        session.redactProviderErrors
          ? "failed to close vocabulary-bound transcription relay after connection disconnect"
          : `failed to close transcription relay session after connection disconnect: ${formatError(error)}`,
      );
    },
  });
}

function enforceTranscriptionSessionLimits(connId: string): void {
  closeExpiredTalkRelaySessions({
    sessions: transcriptionSessions.values(),
    closeSession: (session) => closeTranscriptionSession(session, "completed"),
  });
  assertTalkRelaySessionCapacity([...transcriptionSessions.values()], connId, "transcription Talk");
}

/** Creates a transcription relay session and returns its browser audio contract. */
export function createTalkTranscriptionRelaySession(
  params: CreateTalkTranscriptionRelaySessionParams,
) {
  enforceTranscriptionSessionLimits(params.connId);
  if ("providerConfig" in params) {
    assertRelayInputAudioConfig(params.providerConfig);
  }
  const providerId = "provider" in params ? params.provider.id : params.file.provider;
  if (params.vocabulary) {
    if (params.vocabulary.providerId !== providerId || params.vocabulary.lineage.stage !== "stt") {
      throw new VocabularyError("unavailable");
    }
    params.vocabulary.claimDispatch();
  }
  const transcriptionSessionId = randomUUID();
  const expiresAtMs = Date.now() + TRANSCRIPTION_SESSION_TTL_MS;
  const talk = createTalkSessionController(
    {
      sessionId: transcriptionSessionId,
      mode: "transcription",
      transport: "gateway-relay",
      brain: "none",
      provider: providerId,
    },
    { onEvent: recordTalkObservabilityEvent },
  );
  const eventOwner = {
    id: transcriptionSessionId,
    context: params.context,
    connId: params.connId,
    sessionKey: params.sessionKey,
    talk,
  };
  const emit = (event: TalkTranscriptionRelayEvent, talkEvent?: TalkEventInput) =>
    broadcastToOwner(eventOwner, event, talkEvent);
  const relayRef: { current?: TranscriptionRelaySession } = {};
  const assertCurrent = () => {
    const relay = relayRef.current;
    if (!relay || transcriptionSessions.get(transcriptionSessionId) !== relay) {
      throw new Error("Transcription Talk session is no longer active");
    }
    params.assertCurrent();
    params.vocabulary?.assertCurrent();
  };
  const getActiveRelay = (): TranscriptionRelaySession | undefined => {
    const relay = relayRef.current;
    if (!relay || transcriptionSessions.get(relay.id) !== relay) {
      return undefined;
    }
    try {
      assertTranscriptionAuthority(relay);
      return relay;
    } catch {
      return undefined;
    }
  };
  const onTranscript = (text: string, final: boolean) => {
    const relay = getActiveRelay();
    if (!relay) {
      return;
    }
    try {
      // Hinted STT is shared-derived too; a revoked result is never a raw fallback.
      relay.vocabulary?.assertCanPublish();
    } catch {
      closeTranscriptionSession(relay, "error");
      return;
    }
    const turnId = ensureTranscriptionTurn(relay);
    emit(final ? { type: "transcript", text, final: true } : { type: "partial", text }, {
      type: final ? "transcript.done" : "transcript.delta",
      turnId,
      payload: { text },
      ...(final ? { final: true } : {}),
    });
    if (final) {
      const ended = relay.talk.endTurn({ turnId, payload: {} });
      if (ended.ok) {
        emit({
          type: "transcript",
          text: "",
          final: true,
          talkEvent: ended.event,
        });
      }
    }
  };
  const callbacks = {
    assertCurrent,
    onSpeechStart: () => {
      const relay = getActiveRelay();
      if (!relay || relay.draining) {
        return;
      }
      ensureTranscriptionTurn(relay);
    },
    onPartial: (text: string) => onTranscript(text, false),
    onTranscript: (text: string) => onTranscript(text, true),
    onError: (error: Error) => {
      const relay = getActiveRelay();
      if (!relay) {
        return;
      }
      failTranscriptionSession(relay, error);
    },
  };
  let sharedPrompt: string | undefined;
  if (params.sharedVocabulary?.entries.length) {
    if (!("provider" in params) || params.provider.id !== "openai") {
      throw new VocabularyError("unavailable");
    }
    sharedPrompt = buildOpenAISharedTalkPrompt(
      params.sharedVocabulary,
      normalizeOptionalString(params.providerConfig.prompt),
    );
    if (!sharedPrompt) {
      throw new VocabularyError("limit-exceeded");
    }
  }
  const redactProviderErrors = Boolean(params.vocabulary || sharedPrompt);
  let sttSession: TranscriptionRelaySession["sttSession"];
  try {
    sttSession =
      "file" in params
        ? createTalkFileTranscriptionSession(params.file, callbacks, assertCurrent)
        : params.provider.createSession({
            cfg: params.context.getRuntimeConfig(),
            providerConfig: sharedPrompt
              ? { ...params.providerConfig, prompt: sharedPrompt }
              : params.providerConfig,
            ...callbacks,
          });
  } catch (error) {
    throw redactTranscriptionError(error, redactProviderErrors);
  }
  const relay: TranscriptionRelaySession = {
    id: transcriptionSessionId,
    connId: params.connId,
    sessionKey: params.sessionKey,
    context: params.context,
    assertCurrent,
    sttSession,
    talk,
    expiresAtMs,
    cleanupTimer: setTimeout(() => {
      const active = transcriptionSessions.get(transcriptionSessionId);
      if (active) {
        closeTranscriptionSession(active, "completed");
      }
    }, TRANSCRIPTION_SESSION_TTL_MS).unref(),
    receivedAudio: false,
    draining: false,
    releaseAuthority: params.releaseAuthority,
    vocabulary: params.vocabulary,
    redactProviderErrors,
  };
  relayRef.current = relay;
  transcriptionSessions.set(transcriptionSessionId, relay);
  if (params.vocabulary) {
    try {
      relay.detachVocabulary = params.vocabulary.onInvalidated(() =>
        closeTranscriptionSession(relay, "error"),
      );
      assertCurrent();
    } catch (error) {
      closeTranscriptionSession(relay, "error");
      throw redactTranscriptionError(error, redactProviderErrors);
    }
  }
  registerTalkConnectionCleanup(params.connId, "transcription-relay", () =>
    closeTalkTranscriptionRelaySessionsForConnection(params.connId),
  );
  let connected: Promise<void>;
  try {
    connected = sttSession.connect();
  } catch (error) {
    failTranscriptionSession(relay, error);
    throw redactTranscriptionError(error, relay.redactProviderErrors);
  }
  connected
    .then(() => {
      if (getActiveRelay() !== relay || relay.draining) {
        return;
      }
      emit({ type: "ready" }, { type: "session.ready", payload: null });
    })
    .catch((error: unknown) => {
      const active = transcriptionSessions.get(transcriptionSessionId);
      if (active !== relay) {
        return;
      }
      failTranscriptionSession(active, error);
    });

  return {
    ...(providerId ? { provider: providerId } : {}),
    mode: "transcription" as const,
    transport: "gateway-relay" as const,
    transcriptionSessionId,
    audio: {
      inputEncoding: RELAY_INPUT_ENCODING,
      inputSampleRateHz: RELAY_INPUT_SAMPLE_RATE_HZ,
    } as const,
    expiresAt: Math.floor(expiresAtMs / 1000),
  };
}

function getTranscriptionSession(
  transcriptionSessionId: string,
  connId: string,
  allowDraining = false,
): TranscriptionRelaySession {
  const relay = requireActiveTalkRelaySession({
    sessions: transcriptionSessions,
    sessionId: transcriptionSessionId,
    connId,
    closeSession: (session) => closeTranscriptionSession(session, "completed"),
    unknownSessionMessage: "Unknown transcription Talk session",
  });
  if (relay.draining && !allowDraining) {
    throw new Error("Unknown transcription Talk session");
  }
  return relay;
}

/** Streams one base64-encoded audio frame into the owning transcription relay. */
export function sendTalkTranscriptionRelayAudio(params: {
  transcriptionSessionId: string;
  connId: string;
  audioBase64: string;
}): void {
  if (params.audioBase64.length > MAX_AUDIO_BASE64_BYTES) {
    throw new Error("Transcription Talk audio frame is too large");
  }
  const session = getTranscriptionSession(params.transcriptionSessionId, params.connId);
  const audio = decodeTalkRelayAudioBase64(params.audioBase64, "Transcription Talk");
  assertTranscriptionAuthority(session);
  const turnId = ensureTranscriptionTurn(session);
  try {
    session.sttSession.sendAudio(audio);
  } catch (error) {
    failTranscriptionSession(session, error);
    throw redactTranscriptionError(error, session.redactProviderErrors);
  }
  session.receivedAudio = true;
  broadcastToOwner(session, {
    type: "inputAudio",
    byteLength: audio.byteLength,
    talkEvent: session.talk.emit({
      type: "input.audio.delta",
      turnId,
      payload: { byteLength: audio.byteLength },
    }),
  });
}

/** Finalizes captured audio unless the caller explicitly discards it. */
export function stopTalkTranscriptionRelaySession(params: {
  transcriptionSessionId: string;
  connId: string;
  discard?: boolean;
}): void | Promise<void> {
  const session = getTranscriptionSession(
    params.transcriptionSessionId,
    params.connId,
    params.discard,
  );
  if (params.discard) {
    closeTranscriptionSession(session, "completed");
    return;
  }
  const turnId = session.talk.activeTurnId;
  if (!turnId && !session.receivedAudio) {
    closeTranscriptionSession(session, "completed");
    return;
  }
  assertTranscriptionAuthority(session);
  if (turnId) {
    broadcastToOwner(session, {
      type: "transcript",
      text: "",
      final: true,
      talkEvent: session.talk.emit({
        type: "input.audio.committed",
        turnId,
        payload: {},
        final: true,
      }),
    });
  }
  session.draining = true;
  clearTimeout(session.cleanupTimer);
  if ("finish" in session.sttSession) {
    let finished: Promise<void>;
    try {
      finished = session.sttSession.finish();
    } catch (error) {
      failTranscriptionSession(session, error);
      throw redactTranscriptionError(error, session.redactProviderErrors);
    }
    return finished.then(
      () => closeTranscriptionSession(session, "completed"),
      (error: unknown) => {
        if (transcriptionSessions.get(session.id) !== session) {
          return;
        }
        failTranscriptionSession(session, error);
        throw redactTranscriptionError(error, session.redactProviderErrors);
      },
    );
  }
  session.cleanupTimer = setTimeout(() => {
    if (transcriptionSessions.get(session.id) === session) {
      closeTranscriptionSession(session, "completed");
    }
  }, TRANSCRIPTION_PROVIDER_FINAL_DRAIN_MS).unref();
  try {
    // Providers can flush several finals across asynchronous frames; keep this
    // exact owner registered throughout its bounded provider shutdown window.
    session.sttSession.close();
  } catch (error) {
    closeTranscriptionSession(session, "completed");
    throw redactTranscriptionError(error, session.redactProviderErrors);
  }
}
