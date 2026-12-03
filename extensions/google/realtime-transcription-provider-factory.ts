import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginCapabilityCatalogHostContext } from "openclaw/plugin-sdk/plugin-entry";
import type {
  RealtimeTranscriptionProviderConfig,
  RealtimeTranscriptionProviderPlugin,
  RealtimeTranscriptionWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-transcription-session";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveGoogleEnvApiKey } from "./gemini-auth.js";

const GOOGLE_REALTIME_TRANSCRIPTION_DEFAULT_MODEL = "gemini-3.5-transcribe-live";

const GOOGLE_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
// Voice Call and the Talk relay stream G.711 mu-law at 8 kHz; Gemini Live takes PCM16.
const GOOGLE_REALTIME_TRANSCRIPTION_SAMPLE_RATE = 8_000;
// After audioStreamEnd, Gemini closes the current utterance in well under a second.
const GOOGLE_REALTIME_TRANSCRIPTION_FINALIZE_MS = 2_500;

type GoogleLiveTranscriptionEvent = {
  setupComplete?: unknown;
  error?: { message?: string; code?: number | string };
  serverContent?: {
    inputTranscription?: { text?: string };
    interimInputTranscription?: { text?: string };
  };
  voiceActivity?: { type?: string };
};

function normalizeProviderConfig(
  config: RealtimeTranscriptionProviderConfig,
  cfg?: OpenClawConfig,
) {
  const raw = asOptionalRecord(config);
  const google =
    asOptionalRecord(asOptionalRecord(raw?.providers)?.google) ??
    asOptionalRecord(raw?.google) ??
    raw ??
    {};
  return {
    apiKey: normalizeResolvedSecretInputString({
      value: google.apiKey ?? cfg?.models?.providers?.google?.apiKey,
      path: "plugins.entries.voice-call.config.streaming.providers.google.apiKey",
    }),
    model: normalizeOptionalString(google.model),
  };
}

// The SDK codec is only exported with the realtime-voice runtime, too heavy for
// a provider the capability catalog builds at startup.
const MULAW_TO_PCM16 = Int16Array.from({ length: 256 }, (_, byte) => {
  const inverted = ~byte & 0xff;
  const magnitude = (((inverted & 0x0f) << 3) + 0x84) << ((inverted & 0x70) >> 4);
  return inverted & 0x80 ? 0x84 - magnitude : magnitude - 0x84;
});

function mulawToPcm16(audio: Buffer): Buffer {
  const pcm = Buffer.alloc(audio.length * 2);
  for (let i = 0; i < audio.length; i += 1) {
    pcm.writeInt16LE(MULAW_TO_PCM16[audio[i]!]!, i * 2);
  }
  return pcm;
}

export function buildGoogleRealtimeTranscriptionProvider({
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
    cfg,
    providerConfig,
  }) => Boolean(normalizeProviderConfig(providerConfig, cfg).apiKey || resolveGoogleEnvApiKey());
  return {
    id: "google",
    label: "Gemini Live Transcription",
    defaultModel: GOOGLE_REALTIME_TRANSCRIPTION_DEFAULT_MODEL,
    // After every other bundled provider: setups that already have one of
    // their keys keep it when Google also finds a Gemini key.
    autoSelectOrder: 50,
    resolveConfig: ({ cfg, rawConfig }) => normalizeProviderConfig(rawConfig, cfg),
    isConfigured,
    // A key saved for Google counts only for the provider that config or the
    // request names, as for Deepgram.
    isConfiguredAsync: async (ctx) =>
      isConfigured(ctx) ||
      (ctx.selectedExplicitly === true &&
        (await isProviderAuthProfileConfiguredAsync({
          provider: "google",
          cfg: ctx.cfg,
          profileTypes: ["api_key"],
        }))),
    createSession: (req) => {
      const normalizedConfig = normalizeProviderConfig(req.providerConfig, req.cfg);
      const directApiKey = normalizedConfig.apiKey || resolveGoogleEnvApiKey();
      const model = normalizedConfig.model ?? GOOGLE_REALTIME_TRANSCRIPTION_DEFAULT_MODEL;
      // Gemini sends two shapes: `interimInputTranscription` is the utterance
      // so far and replaces the previous one, `inputTranscription` is settled
      // text to append. This model sends the first while speech goes on and
      // the second to close the utterance.
      let settled = "";
      let running = "";
      let ending = false;
      let finalizeTimer: ReturnType<typeof setTimeout> | undefined;

      const flushTurn = () => {
        const text = settled.trim() || running.trim();
        settled = "";
        running = "";
        if (text) {
          req.onTranscript?.(text);
        }
      };

      const finish = (transport: RealtimeTranscriptionWebSocketTransport) => {
        clearTimeout(finalizeTimer);
        finalizeTimer = undefined;
        flushTurn();
        transport.closeNow();
      };

      const handleEvent = (
        event: GoogleLiveTranscriptionEvent,
        transport: RealtimeTranscriptionWebSocketTransport,
      ) => {
        if (event.setupComplete) {
          transport.markReady();
          return;
        }
        if (event.error) {
          const error = new Error(
            normalizeOptionalString(event.error.message) ?? "Gemini Live transcription error",
          );
          if (transport.isReady()) {
            req.onError?.(error);
          } else {
            transport.failConnect(error);
          }
          return;
        }
        const interim = normalizeOptionalString(
          event.serverContent?.interimInputTranscription?.text,
        );
        if (interim) {
          running = interim;
          req.onPartial?.(interim);
        }
        const final = event.serverContent?.inputTranscription?.text;
        if (final) {
          settled += final;
        }
        switch (event.voiceActivity?.type) {
          case "ACTIVITY_START":
            req.onSpeechStart?.();
            break;
          case "ACTIVITY_END":
            if (ending) {
              finish(transport);
            } else {
              flushTurn();
            }
            break;
          default:
        }
      };

      return createRealtimeTranscriptionWebSocketSession<GoogleLiveTranscriptionEvent>({
        providerId: "google",
        callbacks: req,
        url: GOOGLE_LIVE_URL,
        // createSession stays synchronous; the saved key is read for each (re)connect.
        headers: async () => {
          const apiKey =
            directApiKey ||
            (await resolveProviderAuthProfileApiKey({
              provider: "google",
              cfg: req.cfg,
              profileTypes: ["api_key"],
            }));
          if (!apiKey) {
            throw new Error("Gemini API key missing");
          }
          return { "x-goog-api-key": apiKey };
        },
        closeTimeoutMs: GOOGLE_REALTIME_TRANSCRIPTION_FINALIZE_MS + 500,
        connectTimeoutMessage: "Gemini Live transcription connection timeout",
        connectClosedBeforeReadyMessage: "Gemini Live transcription connection closed before ready",
        reconnectLimitMessage: "Gemini Live transcription reconnect limit reached",
        onOpen: (transport) => {
          // A replacement connection cannot continue the old utterance.
          flushTurn();
          transport.sendJson({ setup: { model: `models/${model}`, inputAudioTranscription: {} } });
        },
        sendAudio: (audio, transport) => {
          transport.sendJson({
            realtimeInput: {
              audio: {
                mimeType: `audio/pcm;rate=${GOOGLE_REALTIME_TRANSCRIPTION_SAMPLE_RATE}`,
                data: mulawToPcm16(audio).toString("base64"),
              },
            },
          });
        },
        onClose: (transport) => {
          ending = true;
          // Gemini only ends an utterance on its own silence detection;
          // audioStreamEnd makes it settle what it heard so far.
          transport.sendJson({ realtimeInput: { audioStreamEnd: true } });
          finalizeTimer = setTimeout(
            () => finish(transport),
            GOOGLE_REALTIME_TRANSCRIPTION_FINALIZE_MS,
          );
        },
        onMessage: handleEvent,
      });
    },
  };
}
