import {
  measureTranscriptDeltaBytes,
  type RealtimeTranscriptionProviderConfig,
  type RealtimeTranscriptionProviderPlugin,
  type RealtimeTranscriptionWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-transcription-provider";
import {
  createStreamingPcmResampler,
  mulawToPcm,
  realtimeVoiceAudioDurationMs,
  toOpenAICompatibleRealtimeAudioFormat,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { isLoopbackHost } from "openclaw/plugin-sdk/request-url";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  asFiniteNumberInRange,
  asSafeIntegerInRange,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { OPENAI_REALTIME_TRANSCRIPTION_DEFAULTS } from "./model-profiles/realtime-transcription.generated.js";
import type { OpenAIRealtimeHost } from "./realtime-host.js";
import {
  createOpenAIRealtimeClientSecret,
  readRealtimeErrorDetail,
  resolveOpenAIProviderConfigRecord,
  resolveOpenAIRealtimeRequestHeaders,
} from "./realtime-provider-shared.js";

type RealtimeEvent = {
  type: string;
  delta?: string;
  transcript?: string;
  item_id?: string;
  previous_item_id?: string | null;
  audio_end_ms?: number;
  error?: unknown;
};

const OPENAI_REALTIME_TRANSCRIPTION_URL = "wss://api.openai.com/v1/realtime?intent=transcription";
const OPENAI_REALTIME_TRANSCRIPTION_MIN_COMMIT_DURATION_MS = 100;
const OPENAI_REALTIME_TRANSCRIPTION_DEFAULT_MODEL = "gpt-4o-transcribe";
const OPENAI_REALTIME_TRANSCRIPTION_MAX_UNRESOLVED_ITEMS = 64;
const OPENAI_REALTIME_TRANSCRIPTION_MAX_ITEM_ID_BYTES = 1024;
const OPENAI_REALTIME_TRANSCRIPTION_MAX_RETAINED_TRANSCRIPT_BYTES = 256 * 1024;
const OPENAI_REALTIME_TRANSCRIPTION_MAX_SETTLED_ITEMS = 4096;
const OPENAI_REALTIME_TRANSCRIPTION_MAX_SETTLED_ID_BYTES = 256 * 1024;
const OPENAI_REALTIME_TRANSCRIPTION_ITEM_OVERFLOW_MESSAGE =
  "OpenAI realtime transcription exceeded the 64 unresolved item limit";
const OPENAI_REALTIME_TRANSCRIPTION_IDENTITY_OVERFLOW_MESSAGE =
  "OpenAI realtime transcription exceeded the 1024-byte item identity limit";
const OPENAI_REALTIME_TRANSCRIPTION_TEXT_OVERFLOW_MESSAGE =
  "OpenAI realtime transcription exceeded the 256 KiB retained transcript limit";
const OPENAI_REALTIME_TRANSCRIPTION_SETTLED_OVERFLOW_MESSAGE =
  "OpenAI realtime transcription exceeded the terminal item history limit";
const OPENAI_REALTIME_TRANSCRIPTION_API_KEY_REQUIRED =
  "OpenAI Realtime transcription requires an OpenAI Platform API key";
const OPENAI_REALTIME_TRANSCRIPTION_API_KEY_REJECTED =
  "OpenAI Realtime transcription rejected the selected API key. Update or remove the active OpenAI API-key source";

function normalizeProviderConfig(
  config: RealtimeTranscriptionProviderConfig,
  requestedModel?: string,
) {
  const raw = resolveOpenAIProviderConfigRecord(config);
  return {
    apiKey:
      normalizeResolvedSecretInputString({
        value: raw.apiKey,
        path: "plugins.entries.voice-call.config.streaming.providers.openai.apiKey",
      }) ??
      normalizeResolvedSecretInputString({
        value: raw.openaiApiKey,
        path: "plugins.entries.voice-call.config.streaming.openaiApiKey",
      }),
    language: normalizeOptionalString(raw.language),
    model:
      requestedModel ?? normalizeOptionalString(raw.model) ?? normalizeOptionalString(raw.sttModel),
    prompt: normalizeOptionalString(raw.prompt),
    silenceDurationMs: asSafeIntegerInRange(raw.silenceDurationMs, { min: 0 }),
    vadThreshold: asFiniteNumberInRange(raw.vadThreshold, { min: 0, max: 1 }),
  };
}

function compatibleEndpoint() {
  const raw = process.env.OPENAI_COMPATIBLE_TRANSCRIPTION_URL?.trim();
  const model = process.env.OPENAI_COMPATIBLE_TRANSCRIPTION_MODEL?.trim();
  if (!raw || !model || !URL.canParse(raw)) {
    return;
  }
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.search && url.search !== "?intent=transcription") ||
    !(url.protocol === "wss:" || (url.protocol === "ws:" && isLoopbackHost(url.hostname)))
  ) {
    return;
  }
  return { url: url.href, model, key: process.env.OPENAI_COMPATIBLE_TRANSCRIPTION_API_KEY?.trim() };
}

export function buildOpenAICompatibleTranscriptionProvider(
  runtime: OpenAIRealtimeHost,
): RealtimeTranscriptionProviderPlugin {
  return buildTranscriptionProvider(runtime, {
    id: "openai-compatible",
    label: "OpenAI-compatible Realtime Transcription",
    resolveConfig: () => ({ model: compatibleEndpoint()?.model }),
    isConfigured: ({ selectedExplicitly }) =>
      selectedExplicitly === true && Boolean(compatibleEndpoint()),
    isConfiguredAsync: async ({ selectedExplicitly }) =>
      selectedExplicitly === true && Boolean(compatibleEndpoint()),
  });
}

export function buildOpenAIRealtimeTranscriptionProvider(
  runtime: OpenAIRealtimeHost,
): RealtimeTranscriptionProviderPlugin {
  return buildTranscriptionProvider(runtime, {
    id: "openai",
    label: "OpenAI Realtime Transcription",
    local: false,
    apiKeyRequired: true,
    aliases: ["openai-realtime"],
    defaultModel: OPENAI_REALTIME_TRANSCRIPTION_DEFAULT_MODEL,
    autoSelectOrder: 10,
    resolveConfig: ({ rawConfig, requestedModel }) =>
      normalizeProviderConfig(rawConfig, requestedModel),
    isConfigured: ({ cfg, providerConfig }) =>
      Boolean(
        normalizeProviderConfig(providerConfig).apiKey ||
        process.env.OPENAI_API_KEY?.trim() ||
        runtime.isProviderAuthProfileConfigured({
          provider: "openai",
          cfg,
          profileTypes: ["api_key"],
        }),
      ),
    isConfiguredAsync: async ({ cfg, providerConfig }) =>
      Boolean(
        normalizeProviderConfig(providerConfig).apiKey ||
        process.env.OPENAI_API_KEY?.trim() ||
        (await runtime.isProviderAuthProfileConfiguredAsync({
          provider: "openai",
          cfg,
          profileTypes: ["api_key"],
        })),
      ),
  });
}

function buildTranscriptionProvider(
  runtime: OpenAIRealtimeHost,
  provider: Omit<RealtimeTranscriptionProviderPlugin, "createSession">,
): RealtimeTranscriptionProviderPlugin {
  const { inputAudio, segmentation } = OPENAI_REALTIME_TRANSCRIPTION_DEFAULTS;
  const turnDetectionType = { "server-vad": "server_vad" }[segmentation.mode];
  return {
    ...provider,
    createSession: (req) => {
      const compatible = provider.id === "openai-compatible";
      const endpoint = compatible ? compatibleEndpoint() : undefined;
      if (compatible && !endpoint) {
        throw new Error(
          "Set OPENAI_COMPATIBLE_TRANSCRIPTION_URL to a wss: or loopback ws: endpoint and OPENAI_COMPATIBLE_TRANSCRIPTION_MODEL to the served model",
        );
      }
      if (endpoint && req.providerConfig.model !== endpoint.model) {
        throw new Error("Compatible transcription model changed before connection");
      }
      const resampler = endpoint ? createStreamingPcmResampler(8_000, 24_000) : undefined;
      const config = {
        ...req,
        ...normalizeProviderConfig(endpoint ? { model: endpoint.model } : req.providerConfig),
      };
      const session = {
        type: "transcription",
        audio: {
          input: {
            format: endpoint
              ? { type: "audio/pcm", rate: 24000 }
              : toOpenAICompatibleRealtimeAudioFormat(inputAudio),
            transcription: {
              model: config.model ?? OPENAI_REALTIME_TRANSCRIPTION_DEFAULT_MODEL,
              ...(config.language ? { language: config.language } : {}),
              ...(config.prompt ? { prompt: config.prompt } : {}),
            },
            turn_detection: endpoint
              ? null
              : {
                  type: turnDetectionType,
                  threshold: config.vadThreshold ?? segmentation.threshold,
                  prefix_padding_ms: segmentation.prefixPaddingMs,
                  silence_duration_ms: config.silenceDurationMs ?? segmentation.silenceDurationMs,
                },
          },
        },
      };
      const pendingTranscripts = new Map<string, { bytes: number; text: string }>();
      const committedItems = new Map<string, string | null | undefined>();
      const completedTranscripts = new Map<string, string | undefined>();
      const trackedItemIds = new Set<string>();
      const settledItemIds = new Set<string>();
      const unkeyedTranscript = "__openclaw_unkeyed_transcript__";
      let retainedTranscriptBytes = 0;
      let settledItemIdBytes = 0;
      let appendedAudioBytes = 0;
      let committedAudioMs = 0;
      let lastVadBoundary: { itemId: string; audioEndMs: number } | undefined;
      let closing = false;
      let finalCommit: { earlyTranscriptItemId?: string } | undefined;

      const resetTranscriptionState = () => {
        pendingTranscripts.clear();
        committedItems.clear();
        completedTranscripts.clear();
        trackedItemIds.clear();
        settledItemIds.clear();
        retainedTranscriptBytes = 0;
        settledItemIdBytes = 0;
        appendedAudioBytes = 0;
        committedAudioMs = 0;
        lastVadBoundary = undefined;
        closing = false;
        finalCommit = undefined;
      };

      const closeIfDrained = (transport: RealtimeTranscriptionWebSocketTransport) => {
        if (closing && !finalCommit && !lastVadBoundary && trackedItemIds.size === 0) {
          transport.closeNow();
        }
      };

      const failTerminal = (error: Error, transport: RealtimeTranscriptionWebSocketTransport) => {
        resetTranscriptionState();
        try {
          config.onError?.(error);
        } catch {
        } finally {
          transport.closeNow();
        }
      };

      const trackItem = (
        itemId: string,
        transport: RealtimeTranscriptionWebSocketTransport,
      ): boolean => {
        if (settledItemIds.has(itemId) || completedTranscripts.has(itemId)) {
          return false;
        }
        if (trackedItemIds.has(itemId)) {
          return true;
        }
        if (trackedItemIds.size >= OPENAI_REALTIME_TRANSCRIPTION_MAX_UNRESOLVED_ITEMS) {
          failTerminal(new Error(OPENAI_REALTIME_TRANSCRIPTION_ITEM_OVERFLOW_MESSAGE), transport);
          return false;
        }
        if (Buffer.byteLength(itemId, "utf8") > OPENAI_REALTIME_TRANSCRIPTION_MAX_ITEM_ID_BYTES) {
          failTerminal(
            new Error(OPENAI_REALTIME_TRANSCRIPTION_IDENTITY_OVERFLOW_MESSAGE),
            transport,
          );
          return false;
        }
        trackedItemIds.add(itemId);
        return true;
      };

      const settleItem = (
        itemId: string,
        transport: RealtimeTranscriptionWebSocketTransport,
      ): boolean => {
        const itemIdBytes = Buffer.byteLength(itemId, "utf8");
        if (
          settledItemIds.size >= OPENAI_REALTIME_TRANSCRIPTION_MAX_SETTLED_ITEMS ||
          itemIdBytes > OPENAI_REALTIME_TRANSCRIPTION_MAX_SETTLED_ID_BYTES - settledItemIdBytes
        ) {
          failTerminal(
            new Error(OPENAI_REALTIME_TRANSCRIPTION_SETTLED_OVERFLOW_MESSAGE),
            transport,
          );
          return false;
        }
        trackedItemIds.delete(itemId);
        for (const [candidateId, previousItemId] of committedItems) {
          if (previousItemId === itemId) {
            committedItems.set(candidateId, null);
          }
        }
        settledItemIds.add(itemId);
        settledItemIdBytes += itemIdBytes;
        return true;
      };

      const commitItem = (
        itemId: string,
        previousItemId: string | null | undefined,
        transport: RealtimeTranscriptionWebSocketTransport,
      ) => {
        if (committedItems.has(itemId) || !trackItem(itemId, transport)) {
          return;
        }
        if (
          previousItemId &&
          Buffer.byteLength(previousItemId, "utf8") >
            OPENAI_REALTIME_TRANSCRIPTION_MAX_ITEM_ID_BYTES
        ) {
          failTerminal(
            new Error(OPENAI_REALTIME_TRANSCRIPTION_IDENTITY_OVERFLOW_MESSAGE),
            transport,
          );
          return;
        }
        committedItems.set(
          itemId,
          previousItemId && settledItemIds.has(previousItemId) ? null : previousItemId,
        );
        const arrivalOrder = new Map(committedItems);
        committedItems.clear();
        const successors = new Map<string, string>();
        for (const [candidateId, previousId] of arrivalOrder) {
          if (previousId) {
            successors.set(previousId, candidateId);
          }
        }
        const appendChain = (startId: string) => {
          let candidateId: string | undefined = startId;
          while (candidateId && !committedItems.has(candidateId)) {
            committedItems.set(candidateId, arrivalOrder.get(candidateId));
            candidateId = successors.get(candidateId);
          }
        };
        for (const [candidateId, previousId] of arrivalOrder) {
          if (previousId == null || settledItemIds.has(previousId)) {
            appendChain(candidateId);
          }
        }
        for (const candidateId of arrivalOrder.keys()) {
          appendChain(candidateId);
        }
      };

      const flushCompletedTranscripts = (
        transport: RealtimeTranscriptionWebSocketTransport,
      ): boolean => {
        while (committedItems.size > 0) {
          const itemId = committedItems.keys().next().value;
          if (!itemId || !completedTranscripts.has(itemId)) {
            return true;
          }
          const previousItemId = committedItems.get(itemId);
          if (
            previousItemId &&
            !settledItemIds.has(previousItemId) &&
            !committedItems.has(previousItemId)
          ) {
            return true;
          }
          committedItems.delete(itemId);
          if (!settleItem(itemId, transport)) {
            return false;
          }
          const transcript = completedTranscripts.get(itemId);
          completedTranscripts.delete(itemId);
          if (transcript) {
            retainedTranscriptBytes -= Buffer.byteLength(transcript, "utf8");
            config.onTranscript?.(transcript);
          }
        }
        return true;
      };

      const completeItem = (
        itemId: string | undefined,
        transcript: string | undefined,
        transport: RealtimeTranscriptionWebSocketTransport,
      ): boolean => {
        const key = itemId ?? unkeyedTranscript;
        if (itemId && !trackItem(itemId, transport)) {
          return false;
        }
        const partialBytes = pendingTranscripts.get(key)?.bytes ?? 0;
        pendingTranscripts.delete(key);
        retainedTranscriptBytes -= partialBytes;
        const transcriptBytes = transcript ? Buffer.byteLength(transcript, "utf8") : 0;
        if (
          transcriptBytes >
          OPENAI_REALTIME_TRANSCRIPTION_MAX_RETAINED_TRANSCRIPT_BYTES - retainedTranscriptBytes
        ) {
          failTerminal(new Error(OPENAI_REALTIME_TRANSCRIPTION_TEXT_OVERFLOW_MESSAGE), transport);
          return false;
        }
        if (!itemId || !committedItems.has(itemId)) {
          if (itemId) {
            if (!settleItem(itemId, transport)) {
              return false;
            }
            if (finalCommit && itemId !== lastVadBoundary?.itemId) {
              finalCommit.earlyTranscriptItemId = itemId;
            }
          } else {
            trackedItemIds.delete(key);
          }
          if (transcript) {
            config.onTranscript?.(transcript);
          }
          return true;
        }
        completedTranscripts.set(itemId, transcript);
        retainedTranscriptBytes += transcriptBytes;
        return flushCompletedTranscripts(transport);
      };

      const appendAudio = (audio: Buffer, transport: RealtimeTranscriptionWebSocketTransport) =>
        audio.length === 0 ||
        transport.sendJson({ type: "input_audio_buffer.append", audio: audio.toString("base64") });

      return runtime.createRealtimeTranscriptionWebSocketSession<RealtimeEvent>({
        providerId: provider.id,
        callbacks: config,
        url: endpoint?.url ?? OPENAI_REALTIME_TRANSCRIPTION_URL,
        headers: async () => {
          if (endpoint) {
            const headers: Record<string, string> = {};
            if (endpoint.key) {
              headers.Authorization = `Bearer ${endpoint.key}`;
            }
            return headers;
          }
          let bearer = config.apiKey;
          if (!bearer) {
            const authToken = await runtime.resolveProviderAuthProfileApiKey({
              provider: "openai",
              cfg: config.cfg,
              profileTypes: ["api_key"],
            });
            if (authToken) {
              const clientSecret = await createOpenAIRealtimeClientSecret(
                {
                  authToken,
                  auditContext: "openai-realtime-transcription-session",
                  session,
                  authRejectedMessage: OPENAI_REALTIME_TRANSCRIPTION_API_KEY_REJECTED,
                },
                runtime,
                "OpenAI Realtime transcription",
              );
              bearer = clientSecret.value;
            } else {
              bearer = process.env.OPENAI_API_KEY?.trim();
              if (!bearer) {
                throw new Error(OPENAI_REALTIME_TRANSCRIPTION_API_KEY_REQUIRED);
              }
            }
          }
          return resolveOpenAIRealtimeRequestHeaders(
            runtime,
            OPENAI_REALTIME_TRANSCRIPTION_URL,
            { Authorization: `Bearer ${bearer}` },
            "websocket",
          );
        },
        connectTimeoutMs: 10_000,
        maxReconnectAttempts: endpoint ? 0 : 5,
        reconnectDelayMs: 1000,
        connectTimeoutMessage: "OpenAI realtime transcription connection timeout",
        connectClosedBeforeReadyMessage:
          "OpenAI realtime transcription connection closed before ready",
        reconnectLimitMessage: endpoint
          ? "Dictation interrupted. Please start a new recording."
          : "OpenAI realtime transcription reconnect limit reached",
        sendAudio: (audio, transport) => {
          const frame = resampler ? resampler.process(mulawToPcm(audio)) : audio;
          if (appendAudio(frame, transport)) {
            appendedAudioBytes += audio.byteLength;
          }
        },
        onClose: (transport) => {
          closing = true;
          const appendedMs = realtimeVoiceAudioDurationMs(inputAudio, appendedAudioBytes);
          const ownedMs = Math.max(committedAudioMs, lastVadBoundary?.audioEndMs ?? 0);
          if (appendedMs - ownedMs >= OPENAI_REALTIME_TRANSCRIPTION_MIN_COMMIT_DURATION_MS) {
            if (
              (resampler && !appendAudio(resampler.flush(), transport)) ||
              !transport.sendJson({ type: "input_audio_buffer.commit" })
            ) {
              failTerminal(
                new Error(
                  "OpenAI realtime transcription could not send its final audio commit; check the provider connection",
                ),
                transport,
              );
              return;
            }
            committedAudioMs = appendedMs;
            finalCommit = {};
          }
          closeIfDrained(transport);
        },
        onOpen: (transport: RealtimeTranscriptionWebSocketTransport) => {
          resetTranscriptionState();
          transport.sendJson({ type: "session.update", session });
        },
        onMessage: (event, transport) => {
          switch (event.type) {
            case "session.updated":
            case "transcription_session.updated":
              transport.markReady();
              return;

            case "input_audio_buffer.committed": {
              if (
                event.item_id &&
                (committedItems.has(event.item_id) || settledItemIds.has(event.item_id)) &&
                finalCommit?.earlyTranscriptItemId !== event.item_id &&
                lastVadBoundary?.itemId !== event.item_id
              ) {
                return;
              }
              const appendedMs = realtimeVoiceAudioDurationMs(inputAudio, appendedAudioBytes);
              committedAudioMs =
                event.item_id && lastVadBoundary?.itemId === event.item_id
                  ? Math.max(committedAudioMs, Math.min(appendedMs, lastVadBoundary.audioEndMs))
                  : appendedMs;
              if (event.item_id) {
                if (event.item_id === lastVadBoundary?.itemId) {
                  lastVadBoundary = undefined;
                } else {
                  finalCommit = undefined;
                }
                commitItem(event.item_id, event.previous_item_id, transport);
                closeIfDrained(transport);
              }
              return;
            }

            case "input_audio_buffer.speech_stopped":
              if (
                event.item_id &&
                typeof event.audio_end_ms === "number" &&
                Number.isFinite(event.audio_end_ms) &&
                event.audio_end_ms >= 0
              ) {
                lastVadBoundary = { itemId: event.item_id, audioEndMs: event.audio_end_ms };
              }
              return;

            case "conversation.item.input_audio_transcription.delta":
              if (event.delta) {
                const key = event.item_id ?? unkeyedTranscript;
                if (!trackItem(key, transport)) {
                  return;
                }
                const pendingTranscript = pendingTranscripts.get(key);
                const previousPartial = pendingTranscript?.text ?? "";
                const deltaBytes = measureTranscriptDeltaBytes(previousPartial, event.delta);
                if (
                  deltaBytes >
                  OPENAI_REALTIME_TRANSCRIPTION_MAX_RETAINED_TRANSCRIPT_BYTES -
                    retainedTranscriptBytes
                ) {
                  failTerminal(
                    new Error(OPENAI_REALTIME_TRANSCRIPTION_TEXT_OVERFLOW_MESSAGE),
                    transport,
                  );
                  return;
                }
                const partial = `${previousPartial}${event.delta}`;
                pendingTranscripts.set(key, {
                  bytes: (pendingTranscript?.bytes ?? 0) + deltaBytes,
                  text: partial,
                });
                retainedTranscriptBytes += deltaBytes;
                config.onPartial?.(partial);
              }
              return;

            case "conversation.item.input_audio_transcription.completed":
              if (completeItem(event.item_id, event.transcript, transport)) {
                closeIfDrained(transport);
              }
              return;

            case "conversation.item.input_audio_transcription.failed":
              if (completeItem(event.item_id, undefined, transport)) {
                config.onError?.(new Error(readRealtimeErrorDetail(event.error)));
                closeIfDrained(transport);
              }
              return;

            case "input_audio_buffer.speech_started": {
              const key = event.item_id ?? unkeyedTranscript;
              const partialBytes = pendingTranscripts.get(key)?.bytes ?? 0;
              pendingTranscripts.delete(key);
              retainedTranscriptBytes -= partialBytes;
              if (!committedItems.has(key)) {
                trackedItemIds.delete(key);
              }
              config.onSpeechStart?.();
              return;
            }

            case "error": {
              const detail = readRealtimeErrorDetail(event.error);
              const error = new Error(detail);
              if (!transport.isReady()) {
                transport.failConnect(error);
              } else {
                config.onError?.(error);
              }
            }

            default:
          }
        },
      });
    },
  };
}
