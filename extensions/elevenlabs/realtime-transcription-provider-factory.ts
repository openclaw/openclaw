import type { PluginCapabilityCatalogHostContext } from "openclaw/plugin-sdk/plugin-entry";
import type {
  RealtimeTranscriptionProviderConfig,
  RealtimeTranscriptionProviderPlugin,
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
import { ELEVENLABS_REALTIME_TRANSCRIPTION_DEFAULTS } from "./model-profiles/realtime-transcription.generated.js";
import { normalizeElevenLabsRealtimeBaseUrl } from "./shared.js";

type ElevenLabsRealtimeTranscriptionEvent = {
  message_type?: string;
  text?: string;
  error?: string;
  message?: string;
  code?: string;
};

const ELEVENLABS_REALTIME_DEFAULT_MODEL = "scribe_v2_realtime";
const ELEVENLABS_AUDIO_FORMAT_PREFIXES = { g711_ulaw: "ulaw", pcm16: "pcm" } as const;
const ELEVENLABS_COMMIT_STRATEGIES = { "server-vad": "vad", manual: "manual" } as const;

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

function normalizeProviderConfig(
  config: RealtimeTranscriptionProviderConfig,
  requestedModel?: string,
) {
  const raw = readNestedElevenLabsConfig(config);
  return {
    apiKey: normalizeResolvedSecretInputString({
      value: raw.apiKey,
      path: "plugins.entries.voice-call.config.streaming.providers.elevenlabs.apiKey",
    }),
    baseUrl: normalizeOptionalString(raw.baseUrl),
    model: requestedModel ?? normalizeOptionalString(raw.modelId ?? raw.model ?? raw.sttModel),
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
  createRealtimeTranscriptionWebSocketSession,
  isProviderAuthProfileConfiguredAsync,
  resolveProviderAuthProfileApiKey,
}: Pick<
  PluginCapabilityCatalogHostContext,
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
    local: false,
    apiKeyRequired: true,
    aliases: ["elevenlabs-realtime", "scribe-v2-realtime"],
    defaultModel: ELEVENLABS_REALTIME_DEFAULT_MODEL,
    autoSelectOrder: 40,
    resolveConfig: ({ rawConfig, requestedModel }) =>
      normalizeProviderConfig(rawConfig, requestedModel),
    isConfigured,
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
      const baseUrl = normalizeElevenLabsRealtimeBaseUrl(config.baseUrl);
      const { inputAudio, segmentation } = ELEVENLABS_REALTIME_TRANSCRIPTION_DEFAULTS;
      const sampleRate = config.sampleRate ?? inputAudio.sampleRateHz;
      const commitStrategy =
        config.commitStrategy ?? ELEVENLABS_COMMIT_STRATEGIES[segmentation.mode];
      // The format names the original carrier. A rate-only override changes chunk metadata
      // and pause accounting without changing the independently configured URL format.
      const audioFormat =
        config.audioFormat ??
        `${ELEVENLABS_AUDIO_FORMAT_PREFIXES[inputAudio.encoding]}_${inputAudio.sampleRateHz}`;
      const mulaw = audioFormat === "ulaw_8000";
      const pauseBytes = MANUAL_COMMIT_PAUSE_SECONDS * sampleRate * (mulaw ? 1 : 2);
      let trailingQuietBytes: number | undefined;
      let pendingTimestampEcho: string | undefined;
      let pendingSegmentCommits = 0;
      let closing = false;

      return createRealtimeTranscriptionWebSocketSession<ElevenLabsRealtimeTranscriptionEvent>({
        providerId: "elevenlabs",
        callbacks: req,
        url: () => {
          const url = new URL(`${baseUrl}/v1/speech-to-text/realtime`);
          url.searchParams.set("model_id", config.model ?? ELEVENLABS_REALTIME_DEFAULT_MODEL);
          url.searchParams.set("audio_format", audioFormat);
          url.searchParams.set("commit_strategy", commitStrategy);
          url.searchParams.set("include_timestamps", "false");
          url.searchParams.set("include_language_detection", "false");
          if (config.languageCode) {
            url.searchParams.set("language_code", config.languageCode);
          }
          if (config.vadSilenceThresholdSecs != null) {
            url.searchParams.set(
              "vad_silence_threshold_secs",
              String(config.vadSilenceThresholdSecs),
            );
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
        },
        headers: async () => {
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
        },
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
