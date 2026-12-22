import type { PluginCapabilityCatalogHostContext } from "openclaw/plugin-sdk/plugin-entry";
import type {
  RealtimeTranscriptionProviderConfig,
  RealtimeTranscriptionProviderPlugin,
  RealtimeTranscriptionWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-transcription-session";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  asOptionalRecord as readRecord,
  normalizeOptionalString,
  parseBooleanValue as readBoolean,
  parseFiniteNumber as readFiniteNumber,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { DEFAULT_DEEPGRAM_AUDIO_BASE_URL, DEFAULT_DEEPGRAM_AUDIO_MODEL } from "./audio.js";

type DeepgramRealtimeTranscriptionEncoding = "linear16" | "mulaw" | "alaw";

type DeepgramRealtimeTranscriptionEvent = {
  type?: string;
  channel?: {
    alternatives?: Array<{
      transcript?: string;
    }>;
  };
  is_final?: boolean;
  speech_final?: boolean;
  from_finalize?: boolean;
  last_word_end?: number;
  error?: unknown;
  message?: string;
};

const DEEPGRAM_REALTIME_DEFAULT_SAMPLE_RATE = 8000;
const DEEPGRAM_REALTIME_DEFAULT_ENCODING: DeepgramRealtimeTranscriptionEncoding = "mulaw";
const DEEPGRAM_REALTIME_DEFAULT_ENDPOINTING_MS = 800;
const DEEPGRAM_REALTIME_CLOSE_TIMEOUT_MS = 5_000;
const DEEPGRAM_REALTIME_MAX_RETAINED_TRANSCRIPT_BYTES = 256 * 1024;
const DEEPGRAM_REALTIME_FINALIZE_FALLBACK_MS = DEEPGRAM_REALTIME_CLOSE_TIMEOUT_MS - 100;

function readNestedDeepgramConfig(rawConfig: RealtimeTranscriptionProviderConfig) {
  const raw = readRecord(rawConfig);
  const providers = readRecord(raw?.providers);
  return readRecord(providers?.deepgram ?? raw?.deepgram ?? raw) ?? {};
}

function normalizeDeepgramEncoding(
  value: unknown,
): DeepgramRealtimeTranscriptionEncoding | undefined {
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === "pcm" || normalized === "pcm_s16le" || normalized === "linear16") {
    return "linear16";
  }
  if (normalized === "ulaw" || normalized === "g711_ulaw" || normalized === "g711-mulaw") {
    return "mulaw";
  }
  if (normalized === "g711_alaw" || normalized === "g711-alaw") {
    return "alaw";
  }
  if (normalized === "mulaw" || normalized === "alaw") {
    return normalized;
  }
  throw new Error(`Invalid Deepgram realtime transcription encoding: ${normalized}`);
}

function normalizeDeepgramRealtimeBaseUrl(value?: string): string {
  const resolved = normalizeOptionalString(value ?? process.env.DEEPGRAM_BASE_URL);
  if (!resolved) {
    return DEFAULT_DEEPGRAM_AUDIO_BASE_URL;
  }
  const parsed = URL.parse(resolved);
  if (!parsed) {
    throw new Error("Invalid Deepgram baseUrl: value is not a valid URL");
  }
  const { protocol } = parsed;
  if (protocol !== "http:" && protocol !== "https:" && protocol !== "ws:" && protocol !== "wss:") {
    // Endpoint URLs can contain userinfo or sensitive query values. Keep the
    // error actionable without echoing the configured value.
    throw new Error(
      `Invalid Deepgram baseUrl: unsupported scheme "${protocol}" (expected http, https, ws, or wss)`,
    );
  }
  return resolved;
}

function normalizeProviderConfig(
  config: RealtimeTranscriptionProviderConfig,
  requestedModel?: string,
) {
  const raw = readNestedDeepgramConfig(config);
  return {
    apiKey: normalizeResolvedSecretInputString({
      value: raw.apiKey,
      path: "plugins.entries.voice-call.config.streaming.providers.deepgram.apiKey",
    }),
    baseUrl: normalizeOptionalString(raw.baseUrl),
    model: requestedModel ?? normalizeOptionalString(raw.model ?? raw.sttModel),
    language: normalizeOptionalString(raw.language),
    sampleRate: readFiniteNumber(raw.sampleRate ?? raw.sample_rate),
    encoding: normalizeDeepgramEncoding(raw.encoding),
    interimResults: readBoolean(raw.interimResults ?? raw.interim_results),
    endpointingMs: readFiniteNumber(raw.endpointingMs ?? raw.endpointing ?? raw.silenceDurationMs),
  };
}

function readErrorDetail(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  const record = readRecord(value);
  const message = normalizeOptionalString(record?.message);
  const code = normalizeOptionalString(record?.code);
  return message ?? code ?? "Deepgram realtime transcription error";
}

export function buildDeepgramRealtimeTranscriptionProvider({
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
  }) => Boolean(normalizeProviderConfig(providerConfig).apiKey || process.env.DEEPGRAM_API_KEY);
  return {
    id: "deepgram",
    label: "Deepgram Realtime Transcription",
    aliases: ["deepgram-realtime", "nova-3-streaming"],
    defaultModel: DEFAULT_DEEPGRAM_AUDIO_MODEL,
    autoSelectOrder: 35,
    resolveConfig: ({
      rawConfig,
      requestedModel,
    }: {
      rawConfig: RealtimeTranscriptionProviderConfig;
      requestedModel?: string;
    }) => normalizeProviderConfig(rawConfig, requestedModel),
    // Retained for synchronous SDK consumers through 2026-12-31.
    isConfigured,
    // A key saved for Deepgram (the store voice notes read) counts when the Voice Call config
    // and the environment have none, and only for the provider that config or the
    // request names. Automatic selection ranks providers as it does without one.
    isConfiguredAsync: async (ctx) =>
      isConfigured(ctx) ||
      (ctx.selectedExplicitly === true &&
        (await isProviderAuthProfileConfiguredAsync({
          provider: "deepgram",
          cfg: ctx.cfg,
          profileTypes: ["api_key"],
        }))),
    createSession: (req) => {
      const normalizedConfig = normalizeProviderConfig(req.providerConfig);
      const directApiKey = normalizedConfig.apiKey || process.env.DEEPGRAM_API_KEY;
      const config = {
        ...req,
        baseUrl: normalizeDeepgramRealtimeBaseUrl(normalizedConfig.baseUrl),
        model: normalizedConfig.model ?? DEFAULT_DEEPGRAM_AUDIO_MODEL,
        sampleRate: normalizedConfig.sampleRate ?? DEEPGRAM_REALTIME_DEFAULT_SAMPLE_RATE,
        encoding: normalizedConfig.encoding ?? DEEPGRAM_REALTIME_DEFAULT_ENCODING,
        interimResults: normalizedConfig.interimResults ?? true,
        endpointingMs: normalizedConfig.endpointingMs ?? DEEPGRAM_REALTIME_DEFAULT_ENDPOINTING_MS,
        language: normalizedConfig.language,
      };
      let speechStarted = false;
      let finalizedTranscript = "";
      let finalizeFallbackFired = false;
      let finalizeFallbackTimer: ReturnType<typeof setTimeout> | undefined;
      let openedOnce = false;

      const joinTranscript = (left: string, right: string) =>
        (left && right ? `${left} ${right}` : left || right).replace(/\s+/g, " ").trim();

      const clearTurn = () => {
        clearTimeout(finalizeFallbackTimer);
        finalizeFallbackTimer = undefined;
        finalizedTranscript = "";
        speechStarted = false;
      };

      const updateTurn = (
        nextFinalized: string,
        nextPartial: string,
        transport: RealtimeTranscriptionWebSocketTransport,
      ) => {
        const retainedBytes =
          Buffer.byteLength(nextFinalized, "utf8") + Buffer.byteLength(nextPartial, "utf8");
        if (retainedBytes > DEEPGRAM_REALTIME_MAX_RETAINED_TRANSCRIPT_BYTES) {
          clearTurn();
          config.onError?.(
            new Error(
              `Deepgram realtime retained transcript exceeded ${DEEPGRAM_REALTIME_MAX_RETAINED_TRANSCRIPT_BYTES} bytes`,
            ),
          );
          transport.closeNow();
          return false;
        }
        finalizedTranscript = nextFinalized;
        return true;
      };

      const flushTurn = () => {
        const full = finalizedTranscript;
        clearTurn();
        if (full) {
          config.onTranscript?.(full);
        }
      };

      const handleEvent = (
        event: DeepgramRealtimeTranscriptionEvent,
        transport: RealtimeTranscriptionWebSocketTransport,
      ) => {
        switch (event.type) {
          case "Results": {
            if (finalizeFallbackFired) {
              return;
            }
            const text = normalizeOptionalString(event.channel?.alternatives?.[0]?.transcript);
            if (text && !speechStarted) {
              speechStarted = true;
              config.onSpeechStart?.();
            }
            if (event.speech_final || event.from_finalize) {
              const nextFinalized = text
                ? joinTranscript(finalizedTranscript, text)
                : finalizedTranscript;
              if (!updateTurn(nextFinalized, "", transport)) {
                return;
              }
              flushTurn();
              return;
            }
            if (!text) {
              return;
            }
            const nextFinalized = event.is_final
              ? joinTranscript(finalizedTranscript, text)
              : finalizedTranscript;
            if (!updateTurn(nextFinalized, event.is_final ? "" : text, transport)) {
              return;
            }
            config.onPartial?.(
              event.is_final ? nextFinalized : joinTranscript(nextFinalized, text),
            );
            return;
          }
          case "UtteranceEnd":
            if ((event.last_word_end ?? -1) >= 0 && !finalizeFallbackFired) {
              flushTurn();
            }
            return;
          case "SpeechStarted":
            speechStarted = true;
            config.onSpeechStart?.();
            return;
          case "Error":
          case "error":
            config.onError?.(new Error(readErrorDetail(event.error ?? event.message)));

          default:
        }
      };

      return createRealtimeTranscriptionWebSocketSession<DeepgramRealtimeTranscriptionEvent>({
        providerId: "deepgram",
        callbacks: config,
        url: () => {
          const url = new URL(config.baseUrl);
          // Self-hosted Deepgram may explicitly use ws:// without TLS. Translate only
          // matching HTTP schemes so direct WebSocket endpoints keep their contract.
          if (url.protocol === "http:") {
            url.protocol = "ws:";
          } else if (url.protocol === "https:") {
            url.protocol = "wss:";
          }
          url.pathname = `${url.pathname.replace(/\/+$/, "")}/listen`;
          url.searchParams.set("model", config.model);
          url.searchParams.set("encoding", config.encoding);
          url.searchParams.set("sample_rate", String(config.sampleRate));
          url.searchParams.set("channels", "1");
          url.searchParams.set("interim_results", String(config.interimResults));
          url.searchParams.set("endpointing", String(config.endpointingMs));
          if (config.interimResults && config.endpointingMs <= 5_000) {
            // Transcript gaps still end a turn when noise keeps VAD endpointing open.
            url.searchParams.set(
              "utterance_end_ms",
              String(Math.max(1_000, Math.ceil(config.endpointingMs))),
            );
          }
          if (config.language) {
            url.searchParams.set("language", config.language);
          }
          return url.toString();
        },
        // createSession stays synchronous; the saved key is read for each (re)connect.
        headers: async () => {
          const apiKey =
            directApiKey ||
            (await resolveProviderAuthProfileApiKey({
              provider: "deepgram",
              cfg: req.cfg,
              profileTypes: ["api_key"],
            }));
          if (!apiKey) {
            throw new Error("Deepgram API key missing");
          }
          return { Authorization: `Token ${apiKey}` };
        },
        readyOnOpen: true,
        closeTimeoutMs: DEEPGRAM_REALTIME_CLOSE_TIMEOUT_MS,
        connectTimeoutMessage: "Deepgram realtime transcription connection timeout",
        connectClosedBeforeReadyMessage:
          "Deepgram realtime transcription connection closed before ready",
        reconnectLimitMessage: "Deepgram realtime transcription reconnect limit reached",
        onOpen: () => {
          if (openedOnce) {
            // The replacement stream cannot replay confirmed text from the old
            // connection. Emit it as an interrupted turn, but discard its partial tail.
            flushTurn();
          } else {
            openedOnce = true;
            clearTurn();
          }
          finalizeFallbackFired = false;
        },
        sendAudio: (audio, transport) => {
          transport.sendBinary(audio);
        },
        onClose: (transport) => {
          if (finalizedTranscript) {
            // Finalize may produce no Results event when Deepgram has no buffered
            // audio left. Preserve already-finalized text before core force-closes.
            finalizeFallbackTimer = setTimeout(() => {
              finalizeFallbackFired = true;
              try {
                flushTurn();
              } catch (error) {
                try {
                  config.onError?.(error instanceof Error ? error : new Error(String(error)));
                } catch {
                  // Error observers must not turn close fallback into an uncaught timer exception.
                }
              }
            }, DEEPGRAM_REALTIME_FINALIZE_FALLBACK_MS);
          }
          transport.sendJson({ type: "Finalize" });
        },
        onMessage: handleEvent,
      });
    },
  };
}
