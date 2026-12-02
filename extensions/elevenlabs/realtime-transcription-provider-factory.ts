import type { PluginCapabilityCatalogHostContext } from "openclaw/plugin-sdk/plugin-entry";
import type {
  RealtimeTranscriptionProviderConfig,
  RealtimeTranscriptionProviderPlugin,
  RealtimeTranscriptionSession,
  RealtimeTranscriptionSessionCreateRequest,
  RealtimeTranscriptionWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-transcription-session";
import {
  calculateMulawRms,
  readPcm16AudioStats,
} from "openclaw/plugin-sdk/realtime-voice-playback";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  asFiniteNumberInRange,
  asOptionalRecord as readRecord,
  asSafeIntegerInRange,
  normalizeOptionalString,
  parseFiniteNumber as readFiniteNumber,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveElevenLabsApiKeyWithProfileFallback } from "./config-api.js";
import { normalizeElevenLabsRealtimeBaseUrl } from "./shared.js";

type ElevenLabsRealtimeTranscriptionEvent = {
  message_type?: string;
  text?: string;
  error?: string;
  message?: string;
  code?: string;
};

const ELEVENLABS_REALTIME_DEFAULT_MODEL = "scribe_v2_realtime";
const ELEVENLABS_REALTIME_DEFAULT_AUDIO_FORMAT = "ulaw_8000";
const ELEVENLABS_REALTIME_DEFAULT_SAMPLE_RATE = 8000;
const ELEVENLABS_REALTIME_DEFAULT_COMMIT_STRATEGY: "manual" | "vad" = "vad";

// Use audio duration rather than packet count or wall time: queued frames can arrive in a burst.
const MANUAL_COMMIT_PAUSE_SECONDS = 0.8;
const MANUAL_SPEECH_RMS = 0.01;

function readNestedElevenLabsConfig(rawConfig: RealtimeTranscriptionProviderConfig) {
  const raw = readRecord(rawConfig);
  const providers = readRecord(raw?.providers);
  return readRecord(providers?.elevenlabs ?? raw?.elevenlabs ?? raw) ?? {};
}

function normalizeCommitStrategy(value: unknown): "manual" | "vad" | undefined {
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === "manual" || normalized === "vad") {
    return normalized;
  }
  throw new Error(`Invalid ElevenLabs realtime transcription commit strategy: ${normalized}`);
}

function normalizePositiveSafeInteger(value: unknown): number | undefined {
  const parsed = readFiniteNumber(value);
  return asSafeIntegerInRange(parsed, { min: 1 });
}

function normalizeFiniteRange(value: unknown, min: number, max: number): number | undefined {
  const parsed = readFiniteNumber(value);
  return asFiniteNumberInRange(parsed, { min, max });
}

function normalizeMinimumDurationMs(value: unknown): number | undefined {
  const parsed = readFiniteNumber(value);
  return asSafeIntegerInRange(parsed, { min: 50, max: 2_000 });
}

function normalizeProviderConfig(config: RealtimeTranscriptionProviderConfig) {
  const raw = readNestedElevenLabsConfig(config);
  return {
    apiKey: normalizeResolvedSecretInputString({
      value: raw.apiKey,
      path: "plugins.entries.voice-call.config.streaming.providers.elevenlabs.apiKey",
    }),
    baseUrl: normalizeOptionalString(raw.baseUrl),
    modelId: normalizeOptionalString(raw.modelId ?? raw.model ?? raw.sttModel),
    audioFormat: normalizeOptionalString(raw.audioFormat ?? raw.audio_format ?? raw.encoding),
    sampleRate: normalizePositiveSafeInteger(raw.sampleRate ?? raw.sample_rate),
    languageCode: normalizeOptionalString(raw.languageCode ?? raw.language),
    commitStrategy: normalizeCommitStrategy(raw.commitStrategy ?? raw.commit_strategy),
    vadSilenceThresholdSecs: normalizeFiniteRange(
      raw.vadSilenceThresholdSecs ?? raw.vad_silence_threshold_secs,
      0.3,
      3,
    ),
    vadThreshold: normalizeFiniteRange(raw.vadThreshold ?? raw.vad_threshold, 0.1, 0.9),
    minSpeechDurationMs: normalizeMinimumDurationMs(
      raw.minSpeechDurationMs ?? raw.min_speech_duration_ms,
    ),
    minSilenceDurationMs: normalizeMinimumDurationMs(
      raw.minSilenceDurationMs ?? raw.min_silence_duration_ms,
    ),
  };
}

function readErrorDetail(event: ElevenLabsRealtimeTranscriptionEvent): string {
  return (
    normalizeOptionalString(event.error) ??
    normalizeOptionalString(event.message) ??
    normalizeOptionalString(event.code) ??
    "ElevenLabs realtime transcription error"
  );
}

function toElevenLabsRealtimeWsUrl(config: ReturnType<typeof normalizeProviderConfig>): string {
  const url = new URL(
    `${normalizeElevenLabsRealtimeBaseUrl(config.baseUrl)}/v1/speech-to-text/realtime`,
  );
  url.searchParams.set("model_id", config.modelId ?? ELEVENLABS_REALTIME_DEFAULT_MODEL);
  url.searchParams.set(
    "audio_format",
    config.audioFormat ?? ELEVENLABS_REALTIME_DEFAULT_AUDIO_FORMAT,
  );
  url.searchParams.set(
    "commit_strategy",
    config.commitStrategy ?? ELEVENLABS_REALTIME_DEFAULT_COMMIT_STRATEGY,
  );
  url.searchParams.set("include_timestamps", "false");
  url.searchParams.set("include_language_detection", "false");
  if (config.languageCode) {
    url.searchParams.set("language_code", config.languageCode);
  }
  if (config.vadSilenceThresholdSecs != null) {
    url.searchParams.set("vad_silence_threshold_secs", String(config.vadSilenceThresholdSecs));
  }
  if (config.vadThreshold != null) {
    url.searchParams.set("vad_threshold", String(config.vadThreshold));
  }
  if (config.minSpeechDurationMs != null) {
    url.searchParams.set("min_speech_duration_ms", String(config.minSpeechDurationMs));
  }
  if (config.minSilenceDurationMs != null) {
    url.searchParams.set("min_silence_duration_ms", String(config.minSilenceDurationMs));
  }
  return url.toString();
}

function createElevenLabsUtteranceSession(
  req: RealtimeTranscriptionSessionCreateRequest,
  config: ReturnType<typeof normalizeProviderConfig>,
  headers: () => Promise<Record<string, string>>,
  createFiniteRealtimeTranscriptionSession: PluginCapabilityCatalogHostContext["createFiniteRealtimeTranscriptionSession"],
  createWebSocketSession: PluginCapabilityCatalogHostContext["createRealtimeTranscriptionWebSocketSession"],
): RealtimeTranscriptionSession {
  const utterance = req.utterance;
  if (
    !utterance ||
    utterance.format.encoding !== "pcm_s16le" ||
    utterance.format.sampleRate !== 16000 ||
    utterance.format.channels !== 1
  ) {
    throw new Error("ElevenLabs finite transcription requires mono PCM16 at 16000 Hz");
  }
  if (config.modelId && config.modelId !== ELEVENLABS_REALTIME_DEFAULT_MODEL) {
    throw new Error(`ElevenLabs finite transcription does not support model ${config.modelId}`);
  }
  const finiteConfig = {
    ...config,
    audioFormat: "pcm_16000",
    sampleRate: 16000,
    commitStrategy: "manual" as const,
  };
  return createFiniteRealtimeTranscriptionSession({
    callbacks: req,
    signal: utterance.signal,
    // Serialize acknowledgments well below Scribe's ~36-second automatic commit.
    // Each acknowledged segment covers its complete byte interval, even on long input.
    segmentBytes: 16000 * 2 * 8,
    frameBytes: 16000 * 2,
    alignmentBytes: 2,
    createSession: (callbacks) => {
      let transport: RealtimeTranscriptionWebSocketTransport | undefined;
      let started = false;
      const session = createWebSocketSession<ElevenLabsRealtimeTranscriptionEvent>({
        providerId: "elevenlabs",
        callbacks,
        lifecycle: "utterance",
        url: () => toElevenLabsRealtimeWsUrl(finiteConfig),
        headers,
        sendAudio: (audio, currentTransport) => {
          if (
            !currentTransport.sendJson({
              message_type: "input_audio_chunk",
              audio_base_64: audio.toString("base64"),
              sample_rate: 16000,
              commit: false,
            })
          ) {
            throw new Error("ElevenLabs finite transcription could not send audio");
          }
        },
        onMessage: (event, currentTransport) => {
          if (event.message_type === "session_started") {
            transport = currentTransport;
            started = true;
            currentTransport.markReady();
            return;
          }
          if (typeof event.error === "string" || event.message_type?.includes("error")) {
            const error = new Error(readErrorDetail(event));
            if (!started) {
              currentTransport.failConnect(error);
            } else {
              callbacks.onError?.(error);
            }
            return;
          }
          if (event.message_type === "partial_transcript" && typeof event.text === "string") {
            callbacks.onPartial?.(event.text);
          } else if (event.message_type === "committed_transcript") {
            if (typeof event.text !== "string") {
              callbacks.onError?.(new Error("ElevenLabs committed transcript is missing text"));
              return;
            }
            callbacks.onTranscript?.(event.text);
          }
        },
      });
      return {
        session,
        commit: () => {
          if (
            !transport?.sendJson({
              message_type: "input_audio_chunk",
              audio_base_64: "",
              sample_rate: 16000,
              commit: true,
            })
          ) {
            throw new Error("ElevenLabs finite transcription could not commit input");
          }
        },
      };
    },
  });
}

function resolveElevenLabsRealtimeApiKey(
  config: ReturnType<typeof normalizeProviderConfig>,
): string | null | undefined {
  return (
    config.apiKey ??
    resolveElevenLabsApiKeyWithProfileFallback() ??
    normalizeOptionalString(process.env.XI_API_KEY)
  );
}

export function buildElevenLabsRealtimeTranscriptionProvider({
  createFiniteRealtimeTranscriptionSession,
  createRealtimeTranscriptionWebSocketSession,
  isProviderAuthProfileConfiguredAsync,
  resolveProviderAuthProfileApiKey,
}: Pick<
  PluginCapabilityCatalogHostContext,
  | "createFiniteRealtimeTranscriptionSession"
  | "createRealtimeTranscriptionWebSocketSession"
  | "isProviderAuthProfileConfiguredAsync"
  | "resolveProviderAuthProfileApiKey"
>): RealtimeTranscriptionProviderPlugin {
  const isConfigured: NonNullable<RealtimeTranscriptionProviderPlugin["isConfigured"]> = ({
    providerConfig,
  }) => Boolean(resolveElevenLabsRealtimeApiKey(normalizeProviderConfig(providerConfig)));
  return {
    id: "elevenlabs",
    label: "ElevenLabs Realtime Transcription",
    aliases: ["elevenlabs-realtime", "scribe-v2-realtime"],
    defaultModel: ELEVENLABS_REALTIME_DEFAULT_MODEL,
    autoSelectOrder: 40,
    utterance: {
      formats: [{ encoding: "pcm_s16le", sampleRate: 16000, channels: 1 }],
      models: [ELEVENLABS_REALTIME_DEFAULT_MODEL],
    },
    resolveConfig: ({ rawConfig }) => normalizeProviderConfig(rawConfig),
    // Retained for synchronous SDK consumers through 2026-12-31.
    isConfigured,
    // A key saved for ElevenLabs (the store voice notes read) counts when the Voice Call config
    // and the environment have none, and only for the provider that config or the
    // request names. Automatic selection ranks providers as it does without one.
    isConfiguredAsync: async (ctx) =>
      isConfigured(ctx) ||
      (ctx.selectedExplicitly === true &&
        (await isProviderAuthProfileConfiguredAsync({
          provider: "elevenlabs",
          cfg: ctx.cfg,
          profileTypes: ["api_key"],
        }))),
    createSession: (req) => {
      const config = normalizeProviderConfig(req.providerConfig);
      const directApiKey = resolveElevenLabsRealtimeApiKey(config);
      // createSession stays synchronous; the saved key is read for each (re)connect.
      const headers = async (): Promise<Record<string, string>> => {
        const apiKey =
          directApiKey ||
          (await resolveProviderAuthProfileApiKey({
            provider: "elevenlabs",
            cfg: req.cfg,
            profileTypes: ["api_key"],
          }));
        if (!apiKey) {
          throw new Error("ElevenLabs API key missing");
        }
        return { "xi-api-key": apiKey };
      };
      if (req.utterance) {
        return createElevenLabsUtteranceSession(
          req,
          config,
          headers,
          createFiniteRealtimeTranscriptionSession,
          createRealtimeTranscriptionWebSocketSession,
        );
      }
      const sampleRate = config.sampleRate ?? ELEVENLABS_REALTIME_DEFAULT_SAMPLE_RATE;
      const commitStrategy = config.commitStrategy ?? ELEVENLABS_REALTIME_DEFAULT_COMMIT_STRATEGY;
      const audioFormat = config.audioFormat ?? ELEVENLABS_REALTIME_DEFAULT_AUDIO_FORMAT;
      const mulaw = audioFormat === "ulaw_8000";
      const pauseBytes = MANUAL_COMMIT_PAUSE_SECONDS * sampleRate * (mulaw ? 1 : 2);
      let trailingQuietBytes: number | undefined;
      let pendingTimestampEcho: string | undefined;
      let pendingSegmentCommits = 0;
      let closing = false;

      return createRealtimeTranscriptionWebSocketSession<ElevenLabsRealtimeTranscriptionEvent>({
        providerId: "elevenlabs",
        callbacks: req,
        url: () => toElevenLabsRealtimeWsUrl(config),
        headers,
        connectTimeoutMessage: "ElevenLabs realtime transcription connection timeout",
        reconnectLimitMessage: "ElevenLabs realtime transcription reconnect limit reached",
        sendAudio: (audio, transport) => {
          let commit = false;
          if (commitStrategy === "manual") {
            const rms = mulaw ? calculateMulawRms(audio) : readPcm16AudioStats(audio).rms / 32768;
            if (rms >= MANUAL_SPEECH_RMS) {
              trailingQuietBytes = 0;
            } else if (trailingQuietBytes !== undefined) {
              trailingQuietBytes += audio.byteLength;
              if (trailingQuietBytes >= pauseBytes) {
                commit = true;
                trailingQuietBytes = undefined;
              }
            }
          }
          const sent = transport.sendJson({
            message_type: "input_audio_chunk",
            audio_base_64: audio.toString("base64"),
            sample_rate: sampleRate,
            commit,
          });
          if (sent && commit) {
            pendingSegmentCommits++;
          }
        },
        onClose: (transport) => {
          closing = transport.sendJson({
            message_type: "input_audio_chunk",
            audio_base_64: "",
            sample_rate: sampleRate,
            commit: true,
          });
        },
        onMessage: (event, transport) => {
          if (event.message_type === "session_started") {
            closing = false;
            pendingSegmentCommits = 0;
            trailingQuietBytes = undefined;
            pendingTimestampEcho = undefined;
            transport.markReady();
            return;
          }
          const isError = typeof event.error === "string" || event.message_type?.includes("error");
          if (!transport.isReady() && isError) {
            transport.failConnect(new Error(readErrorDetail(event)));
            return;
          }
          switch (event.message_type) {
            case "partial_transcript":
              if (event.text) {
                req.onPartial?.(event.text);
              }
              return;
            case "committed_transcript":
            case "committed_transcript_with_timestamps": {
              // A committed segment can have one matching timestamp companion, never another turn.
              const hasTimestamps = event.message_type !== "committed_transcript";
              const isEcho = hasTimestamps && pendingTimestampEcho === event.text;
              pendingTimestampEcho = hasTimestamps ? undefined : event.text;
              if (isEcho) {
                return;
              }
              if (event.text) {
                req.onTranscript?.(event.text);
              }
              if (pendingSegmentCommits > 0) {
                pendingSegmentCommits--;
              } else if (closing) {
                transport.closeNow();
              }
              return;
            }
            default:
              if (isError) {
                req.onError?.(new Error(readErrorDetail(event)));
              }
          }
        },
      });
    },
  };
}
