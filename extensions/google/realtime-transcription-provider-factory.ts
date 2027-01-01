import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { addSafeTimeoutDelayGraceMs } from "openclaw/plugin-sdk/number-runtime";
import type { PluginCapabilityCatalogHostContext } from "openclaw/plugin-sdk/plugin-entry";
import type {
  RealtimeTranscriptionProviderConfig,
  RealtimeTranscriptionProviderPlugin,
  RealtimeTranscriptionWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-transcription-session";
import { mulawToPcm } from "openclaw/plugin-sdk/realtime-voice-provider";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { resolveGoogleEnvApiKey } from "./gemini-auth.js";

const GOOGLE_REALTIME_TRANSCRIPTION_DEFAULT_MODEL = "gemini-transcribe-live-1";

const GOOGLE_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
// Voice Call and the Talk relay stream G.711 mu-law at 8 kHz; Gemini Live takes PCM16.
const GOOGLE_REALTIME_TRANSCRIPTION_SAMPLE_RATE = 8_000;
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
  requestedModel?: string,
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
      path:
        google.apiKey == null
          ? "models.providers.google.apiKey"
          : "plugins.entries.voice-call.config.streaming.providers.google.apiKey",
    }),
    model: (
      normalizeOptionalString(requestedModel) ?? normalizeOptionalString(google.model)
    )?.replace(/^models\//u, ""),
  };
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
    autoSelectOrder: 50,
    apiKeyRequired: true,
    resolveConfig: ({ cfg, rawConfig, requestedModel }) =>
      normalizeProviderConfig(rawConfig, cfg, requestedModel),
    isConfigured,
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
      let ending = false;
      let pendingUtterances = 0;
      let finalizeTimer: ReturnType<typeof setTimeout> | undefined;

      const reportUnconfirmedSpeech = () => {
        if (pendingUtterances > 0) {
          pendingUtterances = 0;
          req.onError?.(
            new Error(
              "Google did not confirm all speech before the connection ended. Retry the missing segment.",
            ),
          );
        }
      };

      const finish = (transport: RealtimeTranscriptionWebSocketTransport) => {
        clearTimeout(finalizeTimer);
        finalizeTimer = undefined;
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
          if (ending || transport.isReady()) {
            pendingUtterances = 0;
            req.onError?.(error);
            if (ending) {
              finish(transport);
            }
          } else {
            transport.failConnect(error);
          }
          return;
        }
        if (event.voiceActivity?.type === "ACTIVITY_START") {
          pendingUtterances++;
          req.onSpeechStart?.();
        }
        const interim = normalizeOptionalString(
          event.serverContent?.interimInputTranscription?.text,
        );
        if (interim) {
          pendingUtterances = Math.max(1, pendingUtterances);
          req.onPartial?.(interim);
        }
        const final = normalizeOptionalString(event.serverContent?.inputTranscription?.text);
        if (final) {
          pendingUtterances = Math.max(0, pendingUtterances - 1);
          req.onTranscript?.(final);
        }
      };

      const finalizeTimeoutMs = resolveTimeoutMs(
        "plugin.google.transcription-finalize",
        GOOGLE_REALTIME_TRANSCRIPTION_FINALIZE_MS,
        req.cfg,
      );
      return createRealtimeTranscriptionWebSocketSession<GoogleLiveTranscriptionEvent>({
        providerId: "google",
        callbacks: {
          ...req,
          onClose: () => {
            clearTimeout(finalizeTimer);
            try {
              reportUnconfirmedSpeech();
            } finally {
              req.onClose?.();
            }
          },
        },
        url: GOOGLE_LIVE_URL,
        headers: async () => {
          if (model !== GOOGLE_REALTIME_TRANSCRIPTION_DEFAULT_MODEL) {
            throw new Error(
              `Google streaming transcription requires ${GOOGLE_REALTIME_TRANSCRIPTION_DEFAULT_MODEL}. Correct or omit the requested model override.`,
            );
          }
          const apiKey =
            directApiKey ||
            (await resolveProviderAuthProfileApiKey({
              provider: "google",
              cfg: req.cfg,
              profileTypes: ["api_key"],
            }));
          if (!apiKey) {
            throw new Error(
              "Gemini API key missing. Set GEMINI_API_KEY or configure a Google API key.",
            );
          }
          return { "x-goog-api-key": apiKey };
        },
        closeTimeoutMs: addSafeTimeoutDelayGraceMs(finalizeTimeoutMs, 500),
        connectTimeoutMessage: "Gemini Live transcription connection timeout",
        connectClosedBeforeReadyMessage: "Gemini Live transcription connection closed before ready",
        reconnectLimitMessage: "Gemini Live transcription reconnect limit reached",
        onOpen: (transport) => {
          reportUnconfirmedSpeech();
          transport.sendJson({ setup: { model: `models/${model}`, inputAudioTranscription: {} } });
        },
        sendAudio: (audio, transport) => {
          transport.sendJson({
            realtimeInput: {
              audio: {
                mimeType: `audio/pcm;rate=${GOOGLE_REALTIME_TRANSCRIPTION_SAMPLE_RATE}`,
                data: mulawToPcm(audio).toString("base64"),
              },
            },
          });
        },
        onClose: (transport) => {
          ending = true;
          // audioStreamEnd can flush multiple utterances. One final does not end the stream.
          transport.sendJson({ realtimeInput: { audioStreamEnd: true } });
          finalizeTimer = setTimeout(() => {
            try {
              reportUnconfirmedSpeech();
            } finally {
              finish(transport);
            }
          }, finalizeTimeoutMs);
        },
        onMessage: handleEvent,
      });
    },
  };
}
