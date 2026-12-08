import { randomUUID } from "node:crypto";
import { parseFiniteNumber as readFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { TalkDictationRecoveryResult } from "../../../packages/gateway-protocol/src/index.js";
import { formatErrorMessage as formatError } from "../../infra/errors.js";
import type { RealtimeTranscriptionProviderPlugin } from "../../plugins/types.js";
import type { RealtimeTranscriptionProviderConfig } from "../../realtime-transcription/provider-types.js";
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

const TRANSCRIPTION_SESSION_TTL_MS = 30 * 60 * 1000;
// Realtime transcription websocket owners retain provider sockets for this
// bounded interval so a graceful close can still deliver its final transcript.
const TRANSCRIPTION_PROVIDER_FINAL_DRAIN_MS = 5_000;
const FILE_RECOVERY_FINAL_DRAIN_MS = 120_000;
const DICTATION_RECOVERY_TTL_MS = 5 * 60_000;
const MAX_DICTATION_RECOVERIES = 64;
const MAX_DICTATION_RECOVERY_TEXT_LENGTH = 32_768;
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
  detached: boolean;
  recovery?: { key: string; order: number; text: string };
  releaseAuthority?: () => void;
};

type CreateTalkTranscriptionRelaySessionParams = {
  context: GatewayRequestContext;
  connId: string;
  sessionKey?: string;
  assertCurrent: () => void;
  recoveryKey?: string;
  signal?: AbortSignal;
  releaseAuthority?: () => void;
} & (
  | {
      provider: RealtimeTranscriptionProviderPlugin;
      providerConfig: RealtimeTranscriptionProviderConfig;
    }
  | { file: TalkFileTranscriptionConfig }
);

const transcriptionSessions = new Map<string, TranscriptionRelaySession>();
type DictationRecovery = {
  key: string;
  connId: string;
  order: number;
  available: boolean;
  text?: string;
  timer: ReturnType<typeof setTimeout>;
};
const dictationRecoveries = new WeakMap<GatewayRequestContext, Map<string, DictationRecovery>>();
let nextDictationOrder = 0;

function removeDictationRecovery(records: Map<string, DictationRecovery>, recordingId: string) {
  clearTimeout(records.get(recordingId)?.timer);
  records.delete(recordingId);
}

export function readTalkDictationRecovery(
  context: GatewayRequestContext,
  key: string,
  acknowledge: readonly string[] = [],
): TalkDictationRecoveryResult {
  const records = dictationRecoveries.get(context);
  if (!records) {
    return { recordings: [] };
  }
  for (const id of acknowledge) {
    if (records.get(id)?.key === key) {
      removeDictationRecovery(records, id);
    }
  }
  const recordings: TalkDictationRecoveryResult["recordings"] = [...records]
    .filter(([, recording]) => recording.key === key && recording.available)
    .toSorted(([, left], [, right]) => left.order - right.order)
    .map(([recordingId, recording]) =>
      recording.text === undefined
        ? { recordingId, status: "pending" }
        : { recordingId, status: "ready", text: recording.text },
    );
  return { recordings };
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
  session: TranscriptionRelaySession,
  event: TalkTranscriptionRelayEvent,
  talkEvent?: TalkEventInput,
): void {
  if (session.detached) {
    return;
  }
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
  const records = dictationRecoveries.get(session.context);
  const recovery = records?.get(session.id);
  if (records && recovery) {
    try {
      session.assertCurrent();
      const text = session.recovery?.text;
      if (text) {
        recovery.text = text;
      } else {
        removeDictationRecovery(records, session.id);
      }
    } catch {
      removeDictationRecovery(records, session.id);
    }
  }
  transcriptionSessions.delete(session.id);
  forgetUnifiedTalkSession(session.id);
  clearTimeout(session.cleanupTimer);
  try {
    if (!session.draining || "finish" in session.sttSession) {
      session.sttSession.close();
    }
  } finally {
    // Provider teardown may throw, but the owner-visible terminal event must
    // still complete so disconnect cleanup cannot leave ambiguous state.
    session.releaseAuthority?.();
    broadcastToOwner(
      session,
      { type: "close", reason },
      { type: "session.closed", payload: { reason }, final: true },
    );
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

function failTranscriptionSession(session: TranscriptionRelaySession, message: string): void {
  if (transcriptionSessions.get(session.id) !== session) {
    return;
  }
  broadcastToOwner(
    session,
    { type: "error", message },
    { type: "session.error", payload: { message }, final: true },
  );
  closeTranscriptionSession(session, "error");
}

/** Releases every transcription relay owned by a disconnected gateway connection. */
function closeTalkTranscriptionRelaySessionsForConnection(
  context: GatewayRequestContext,
  connId: string,
): Promise<void> {
  for (const record of dictationRecoveries.get(context)?.values() ?? []) {
    if (record.connId === connId) {
      record.available = true;
    }
  }
  return closeTalkRelaySessionsForConnection({
    sessions: transcriptionSessions.values(),
    connId,
    closeSession: (session) => {
      if (!session.recovery || !session.receivedAudio) {
        closeTranscriptionSession(session, "completed");
        return;
      }
      session.detached = true;
      forgetUnifiedTalkSession(session.id);
      if (!session.draining) {
        return finishTranscriptionSession(session);
      }
      if ("finish" in session.sttSession) {
        scheduleTranscriptionFinalizationTimeout(session, FILE_RECOVERY_FINAL_DRAIN_MS);
      }
    },
    onCloseError: (error, session) => {
      session.context.logGateway.warn(
        `failed to close transcription relay session after connection disconnect: ${formatError(error)}`,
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
  const relayRef: { current?: TranscriptionRelaySession } = {};
  const assertCurrent = () => {
    const relay = relayRef.current;
    if (!relay || transcriptionSessions.get(transcriptionSessionId) !== relay) {
      throw new Error("Transcription Talk session is no longer active");
    }
    params.assertCurrent();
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
    if (final && relay.recovery) {
      const segment = text.trim();
      const previous = relay.recovery.text;
      const separator = previous ? " " : "";
      const remaining = MAX_DICTATION_RECOVERY_TEXT_LENGTH - previous.length - separator.length;
      if (segment && remaining > 0) {
        relay.recovery.text = previous + separator + segment.slice(0, remaining).trimEnd();
      }
    }
    if (relay.detached) {
      return;
    }
    const turnId = ensureTranscriptionTurn(relay);
    broadcastToOwner(
      relay,
      final ? { type: "transcript", text, final: true } : { type: "partial", text },
      {
        type: final ? "transcript.done" : "transcript.delta",
        turnId,
        payload: { text },
        ...(final ? { final: true } : {}),
      },
    );
    if (final) {
      const ended = relay.talk.endTurn({ turnId, payload: {} });
      if (ended.ok) {
        broadcastToOwner(relay, {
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
    onClose: () => {
      const relay = relayRef.current;
      if (relay?.draining) {
        closeTranscriptionSession(relay, "completed");
      }
    },
    onError: (error: Error) => {
      const relay = getActiveRelay();
      if (!relay) {
        return;
      }
      failTranscriptionSession(relay, error.message);
    },
  };
  const sttSession =
    "file" in params
      ? createTalkFileTranscriptionSession(params.file, callbacks, assertCurrent)
      : params.provider.createSession({
          cfg: params.context.getRuntimeConfig(),
          providerConfig: params.providerConfig,
          ...callbacks,
        });
  const onAbort = () => {
    try {
      closeTranscriptionSession(relay, "error");
    } catch (error) {
      params.context.logGateway.warn(
        "failed to close revoked dictation relay: " + formatError(error),
      );
    }
  };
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
    detached: false,
    ...(params.recoveryKey
      ? { recovery: { key: params.recoveryKey, text: "", order: nextDictationOrder++ } }
      : {}),
    releaseAuthority: () => {
      params.signal?.removeEventListener("abort", onAbort);
      params.releaseAuthority?.();
    },
  };
  relayRef.current = relay;
  transcriptionSessions.set(transcriptionSessionId, relay);
  params.signal?.addEventListener("abort", onAbort, { once: true });
  registerTalkConnectionCleanup(params.connId, "transcription-relay", () =>
    closeTalkTranscriptionRelaySessionsForConnection(params.context, params.connId),
  );
  sttSession
    .connect()
    .then(() => {
      if (getActiveRelay() !== relay || relay.draining) {
        return;
      }
      broadcastToOwner(relay, { type: "ready" }, { type: "session.ready", payload: null });
    })
    .catch((error: unknown) => {
      const active = transcriptionSessions.get(transcriptionSessionId);
      if (active !== relay) {
        return;
      }
      failTranscriptionSession(active, error instanceof Error ? error.message : String(error));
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
  if (relay.detached || (relay.draining && !allowDraining)) {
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
    failTranscriptionSession(session, error instanceof Error ? error.message : String(error));
    throw error;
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
    const records = dictationRecoveries.get(session.context);
    if (records) {
      removeDictationRecovery(records, session.id);
    }
    closeTranscriptionSession(session, "completed");
    return;
  }
  return finishTranscriptionSession(session);
}

function scheduleTranscriptionFinalizationTimeout(
  session: TranscriptionRelaySession,
  delayMs: number,
) {
  session.cleanupTimer = setTimeout(() => {
    failTranscriptionSession(
      session,
      "Transcription provider " +
        session.talk.context.provider +
        " timed out while finalizing dictation.",
    );
  }, delayMs).unref();
}

function finishTranscriptionSession(session: TranscriptionRelaySession): void | Promise<void> {
  const turnId = session.talk.activeTurnId;
  if (!turnId && !session.receivedAudio) {
    closeTranscriptionSession(session, "completed");
    return;
  }
  assertTranscriptionAuthority(session);
  if (session.recovery && session.receivedAudio) {
    const records =
      dictationRecoveries.get(session.context) ?? new Map<string, DictationRecovery>();
    dictationRecoveries.set(session.context, records);
    if (records.size >= MAX_DICTATION_RECOVERIES) {
      const oldest = records.keys().next().value;
      if (oldest !== undefined) {
        removeDictationRecovery(records, oldest);
      }
    }
    const id = session.id;
    records.set(id, {
      key: session.recovery.key,
      connId: session.connId,
      order: session.recovery.order,
      available: session.detached,
      timer: setTimeout(
        () => removeDictationRecovery(records, id),
        DICTATION_RECOVERY_TTL_MS,
      ).unref(),
    });
  }
  if (turnId && !session.detached) {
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
    if (session.detached) {
      scheduleTranscriptionFinalizationTimeout(session, FILE_RECOVERY_FINAL_DRAIN_MS);
    }
    return session.sttSession.finish().then(
      () => closeTranscriptionSession(session, "completed"),
      (error: unknown) => {
        if (transcriptionSessions.get(session.id) !== session) {
          return;
        }
        failTranscriptionSession(session, error instanceof Error ? error.message : String(error));
        throw error;
      },
    );
  }
  scheduleTranscriptionFinalizationTimeout(session, TRANSCRIPTION_PROVIDER_FINAL_DRAIN_MS);
  try {
    // Providers can flush several finals across asynchronous frames; keep this
    // exact owner registered throughout its bounded provider shutdown window.
    session.sttSession.close();
  } catch (error) {
    closeTranscriptionSession(session, "completed");
    throw error;
  }
}
