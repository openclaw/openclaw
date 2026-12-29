import type { PluginCapabilityCatalogHostContext } from "openclaw/plugin-sdk/plugin-entry";
import type {
  RealtimeTranscriptionProviderConfig,
  RealtimeTranscriptionProviderPlugin,
  RealtimeTranscriptionWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-transcription-session";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  normalizeOptionalString,
  parseBooleanValue as readBoolean,
  parseFiniteNumber as readFiniteNumber,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DEFAULT_MAYNA_MODEL,
  PLIVO_API_ORIGIN,
  applyMaynaLanguageParams,
  normalizeMaynaKeyterms,
  normalizeMaynaLanguage,
  normalizeMaynaLanguageList,
  plivoBasicAuth,
  plivoCredentialsError,
  readPlivoSttConfig,
  resolvePlivoSttCredentials,
} from "./mayna-shared.js";

type MaynaEncoding = "linear16" | "mulaw" | "alaw";

type MaynaRealtimeEvent = {
  type?: string;
  channel?: { alternatives?: Array<{ transcript?: string }> };
  is_final?: boolean;
  speech_final?: boolean;
  from_finalize?: boolean;
  last_word_end?: number;
  code?: string;
  message?: string;
};

// Phone audio from voice-call arrives as 8 kHz mu-law and goes to Mayna unchanged.
const MAYNA_DEFAULT_ENCODING: MaynaEncoding = "mulaw";
const MAYNA_DEFAULT_SAMPLE_RATE = 8_000;
// Mayna rounds endpointing to 96, 128, 160 or 192 ms; 192 is its default and maximum.
const MAYNA_ENDPOINTING_STEPS = [96, 128, 160, 192] as const;
const MAYNA_CLOSE_TIMEOUT_MS = 5_000;
const MAYNA_FINALIZE_FALLBACK_MS = MAYNA_CLOSE_TIMEOUT_MS - 100;
const MAYNA_MAX_RETAINED_TRANSCRIPT_BYTES = 256 * 1024;

function toMaynaEncoding(value: string): MaynaEncoding {
  const normalized = value.toLowerCase();
  if (normalized === "pcm" || normalized === "pcm_s16le" || normalized === "linear16") {
    return "linear16";
  }
  if (["ulaw", "mulaw", "pcm_mulaw", "g711_ulaw", "g711-mulaw"].includes(normalized)) {
    return "mulaw";
  }
  if (["alaw", "pcm_alaw", "g711_alaw", "g711-alaw"].includes(normalized)) {
    return "alaw";
  }
  throw new Error(`Invalid Mayna realtime transcription encoding: ${value}`);
}

/** Rounds to the nearest endpointing step Mayna supports, or returns false to turn it off. */
export function toMaynaEndpointing(value: number | false | undefined): number | false {
  if (value === false) {
    return false;
  }
  if (value === undefined) {
    return 192;
  }
  return MAYNA_ENDPOINTING_STEPS.reduce((best, step) =>
    Math.abs(step - value) < Math.abs(best - value) ? step : best,
  );
}

function normalizeProviderConfig(config: RealtimeTranscriptionProviderConfig) {
  const raw = readPlivoSttConfig(config);
  const encoding = normalizeOptionalString(raw.encoding);
  const endpointing = raw.endpointingMs ?? raw.endpointing;
  return {
    // Keep the configured account at the top level. The host passes this object back through
    // this function, so nesting the pair would lose it and let the environment take over.
    authId: normalizeOptionalString(raw.authId),
    // `apiKey` is the slot the host resolves SecretRefs for; `authToken` is a plain-text alias.
    apiKey: normalizeResolvedSecretInputString({
      value: raw.apiKey ?? raw.authToken,
      path: "plugins.entries.voice-call.config.streaming.providers.plivo.apiKey",
    }),
    model: normalizeOptionalString(raw.model ?? raw.sttModel) ?? DEFAULT_MAYNA_MODEL,
    language: normalizeMaynaLanguage(raw.language),
    languages: normalizeMaynaLanguageList(raw.languages),
    keyterms: normalizeMaynaKeyterms(raw.keyterms ?? raw.keyterm),
    sampleRate: readFiniteNumber(raw.sampleRate ?? raw.sample_rate),
    encoding: encoding ? toMaynaEncoding(encoding) : undefined,
    interimResults: readBoolean(raw.interimResults ?? raw.interim_results),
    endpointing:
      endpointing === false || endpointing === "false"
        ? (false as const)
        : readFiniteNumber(endpointing),
  };
}

function resolveConfiguredCredentials(config: { authId?: string; apiKey?: string }) {
  return resolvePlivoSttCredentials({ authId: config.authId, authToken: config.apiKey }, "apiKey");
}

/** Builds the Mayna realtime URL. Exported for tests. */
export function buildMaynaRealtimeUrl(options: {
  authId: string;
  model: string;
  language?: string;
  languages?: string[];
  keyterms?: string[];
  encoding: MaynaEncoding;
  sampleRate: number;
  interimResults: boolean;
  endpointing: number | false;
}): string {
  const url = new URL(`${PLIVO_API_ORIGIN}/v1/Account/${options.authId}/STT/Realtime/`);
  url.protocol = "wss:";
  url.searchParams.set("model", options.model);
  applyMaynaLanguageParams(url.searchParams, options);
  url.searchParams.set("encoding", options.encoding);
  url.searchParams.set("sample_rate", String(options.sampleRate));
  url.searchParams.set("interim_results", String(options.interimResults));
  url.searchParams.set("endpointing", String(options.endpointing));
  url.searchParams.set("vad_events", "true");
  if (options.interimResults) {
    url.searchParams.set("utterance_end_ms", "1000");
  }
  return url.toString();
}

export function buildMaynaRealtimeTranscriptionProvider({
  createRealtimeTranscriptionWebSocketSession,
}: Pick<
  PluginCapabilityCatalogHostContext,
  "createRealtimeTranscriptionWebSocketSession"
>): RealtimeTranscriptionProviderPlugin {
  const isConfigured: NonNullable<RealtimeTranscriptionProviderPlugin["isConfigured"]> = ({
    providerConfig,
    selectedExplicitly,
  }) =>
    // Live call audio goes to Mayna only when the user picks it. Installing the plugin for files,
    // with Plivo credentials in the environment, must not send calls there.
    selectedExplicitly === true &&
    Boolean(resolveConfiguredCredentials(normalizeProviderConfig(providerConfig)));

  return {
    id: "plivo",
    label: "Plivo Mayna Realtime Transcription",
    aliases: ["mayna", "plivo-mayna", "mayna-streaming"],
    defaultModel: DEFAULT_MAYNA_MODEL,
    // No autoSelectOrder: isConfigured turns down automatic selection.
    resolveConfig: ({ rawConfig }) => normalizeProviderConfig(rawConfig),
    isConfigured,
    isConfiguredAsync: async (ctx) => {
      const configured = isConfigured(ctx);
      if (!configured && ctx.selectedExplicitly) {
        // Voice Call only reports "not configured", so say which credential to fix.
        // Loaded here because the capability catalog must not import host logging.
        const { createSubsystemLogger } = await import("openclaw/plugin-sdk/runtime-env");
        createSubsystemLogger("plivo-stt").warn(
          plivoCredentialsError(normalizeProviderConfig(ctx.providerConfig).authId).message,
        );
      }
      return configured;
    },
    createSession: (req) => {
      const normalized = normalizeProviderConfig(req.providerConfig);
      const credentials = resolveConfiguredCredentials(normalized);
      const config = {
        ...req,
        model: normalized.model,
        language: normalized.language,
        languages: normalized.languages,
        keyterms: normalized.keyterms,
        encoding: normalized.encoding ?? MAYNA_DEFAULT_ENCODING,
        sampleRate: normalized.sampleRate ?? MAYNA_DEFAULT_SAMPLE_RATE,
        interimResults: normalized.interimResults ?? true,
        endpointing: toMaynaEndpointing(normalized.endpointing),
      };

      let speechStarted = false;
      let finalizedTranscript = "";
      let closing = false;
      let openedOnce = false;
      let finalizeFallbackTimer: ReturnType<typeof setTimeout> | undefined;

      const joinTranscript = (left: string, right: string) =>
        (left && right ? `${left} ${right}` : left || right).replace(/\s+/g, " ").trim();

      const clearTurn = () => {
        finalizedTranscript = "";
        speechStarted = false;
      };

      const updateTurn = (
        nextFinalized: string,
        nextPartial: string,
        transport: RealtimeTranscriptionWebSocketTransport,
      ) => {
        const retained =
          Buffer.byteLength(nextFinalized, "utf8") + Buffer.byteLength(nextPartial, "utf8");
        if (retained > MAYNA_MAX_RETAINED_TRANSCRIPT_BYTES) {
          clearTurn();
          config.onError?.(
            new Error(
              `Mayna realtime retained transcript exceeded ${MAYNA_MAX_RETAINED_TRANSCRIPT_BYTES} bytes`,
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
        event: MaynaRealtimeEvent,
        transport: RealtimeTranscriptionWebSocketTransport,
      ) => {
        switch (event.type) {
          case "Results": {
            const transcript = event.channel?.alternatives?.[0]?.transcript;
            // Mayna can send a final "." about a second after a turn ends. Passing it on would
            // start a new turn and drop the reply to the real one.
            const text = /[\p{L}\p{N}]/u.test(transcript ?? "")
              ? normalizeOptionalString(transcript)
              : undefined;
            if (text && !speechStarted) {
              speechStarted = true;
              config.onSpeechStart?.();
            }
            if (event.speech_final || event.from_finalize) {
              const next = text ? joinTranscript(finalizedTranscript, text) : finalizedTranscript;
              if (!updateTurn(next, "", transport)) {
                return;
              }
              flushTurn();
              if (closing && event.from_finalize) {
                clearTimeout(finalizeFallbackTimer);
                transport.closeNow();
              }
              return;
            }
            if (!text) {
              return;
            }
            const next = event.is_final
              ? joinTranscript(finalizedTranscript, text)
              : finalizedTranscript;
            if (!updateTurn(next, event.is_final ? "" : text, transport)) {
              return;
            }
            config.onPartial?.(event.is_final ? next : joinTranscript(next, text));
            return;
          }
          case "UtteranceEnd":
            if ((event.last_word_end ?? -1) >= 0) {
              flushTurn();
            }
            return;
          case "SpeechStarted":
            speechStarted = true;
            config.onSpeechStart?.();
            return;
          case "error":
            config.onError?.(
              new Error(event.message ?? event.code ?? "Plivo Mayna realtime transcription error"),
            );

          default:
        }
      };

      return createRealtimeTranscriptionWebSocketSession<MaynaRealtimeEvent>({
        providerId: "plivo",
        callbacks: config,
        url: () => {
          if (!credentials) {
            throw plivoCredentialsError(normalized.authId);
          }
          return buildMaynaRealtimeUrl({ authId: credentials.authId, ...config });
        },
        headers: async () => {
          if (!credentials) {
            throw plivoCredentialsError(normalized.authId);
          }
          return { Authorization: plivoBasicAuth(credentials) };
        },
        readyOnOpen: true,
        closeTimeoutMs: MAYNA_CLOSE_TIMEOUT_MS,
        connectTimeoutMessage: "Plivo Mayna realtime transcription connection timeout",
        connectClosedBeforeReadyMessage:
          "Plivo Mayna realtime transcription connection closed before ready",
        reconnectLimitMessage: "Plivo Mayna realtime transcription reconnect limit reached",
        onOpen: () => {
          closing = false;
          clearTimeout(finalizeFallbackTimer);
          if (openedOnce) {
            flushTurn();
          } else {
            openedOnce = true;
            clearTurn();
          }
        },
        sendAudio: (audio, transport) => {
          transport.sendBinary(audio);
        },
        onClose: (transport) => {
          // Mayna bills every second the stream is open, so finalize and close promptly.
          closing = true;
          finalizeFallbackTimer = setTimeout(() => {
            try {
              flushTurn();
            } catch (error) {
              try {
                config.onError?.(error instanceof Error ? error : new Error(String(error)));
              } catch {}
            } finally {
              transport.closeNow();
            }
          }, MAYNA_FINALIZE_FALLBACK_MS);
          transport.sendJson({ type: "Finalize" });
        },
        onMessage: handleEvent,
      });
    },
  };
}
