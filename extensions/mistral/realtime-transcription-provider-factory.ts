import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginCapabilityCatalogHostContext } from "openclaw/plugin-sdk/plugin-entry";
import { isNonSecretApiKeyMarker } from "openclaw/plugin-sdk/provider-auth-markers";
import {
  measureTranscriptDeltaBytes,
  type RealtimeTranscriptionProviderConfig,
  type RealtimeTranscriptionProviderPlugin,
  type RealtimeTranscriptionWebSocketTransport,
} from "openclaw/plugin-sdk/realtime-transcription-provider";
import {
  normalizeResolvedSecretInputString,
  normalizeSecretInput,
  resolveSecretInputString,
} from "openclaw/plugin-sdk/secret-input";
import {
  asOptionalRecord as readRecord,
  normalizeOptionalString,
  parseFiniteNumber as readFiniteNumber,
} from "openclaw/plugin-sdk/string-coerce-runtime";

type MistralRealtimeTranscriptionEncoding =
  | "pcm_s16le"
  | "pcm_s32le"
  | "pcm_f16le"
  | "pcm_f32le"
  | "pcm_mulaw"
  | "pcm_alaw";

type MistralRealtimeTranscriptionEvent = {
  type?: string;
  text?: string;
  error?: {
    message?: unknown;
    code?: number;
  };
};

const MISTRAL_REALTIME_DEFAULT_BASE_URL = "wss://api.mistral.ai";
const MISTRAL_REALTIME_DEFAULT_MODEL = "voxtral-mini-transcribe-realtime-2602";
const MISTRAL_REALTIME_DEFAULT_SAMPLE_RATE = 8000;
const MISTRAL_REALTIME_DEFAULT_ENCODING: MistralRealtimeTranscriptionEncoding = "pcm_mulaw";
const MISTRAL_REALTIME_DEFAULT_DELAY_MS = 800;
const MISTRAL_REALTIME_SPEECH_CONTENT = /[\p{L}\p{N}]/u;
const MISTRAL_REALTIME_MAX_PARTIAL_TRANSCRIPT_BYTES = 256 * 1024;
const MISTRAL_REALTIME_PARTIAL_TRANSCRIPT_OVERFLOW_MESSAGE =
  "Mistral realtime transcription exceeded the 256 KiB in-progress transcript limit";

function readNestedMistralConfig(rawConfig: RealtimeTranscriptionProviderConfig) {
  const raw = readRecord(rawConfig);
  const providers = readRecord(raw?.providers);
  return readRecord(providers?.mistral ?? raw?.mistral ?? raw) ?? {};
}

function normalizeMistralEncoding(
  value: unknown,
): MistralRealtimeTranscriptionEncoding | undefined {
  const normalized = normalizeOptionalString(value)?.toLowerCase();
  if (!normalized) {
    return undefined;
  }
  switch (normalized) {
    case "pcm":
    case "linear16":
    case "pcm_s16le":
      return "pcm_s16le";
    case "pcm_s32le":
    case "pcm_f16le":
    case "pcm_f32le":
      return normalized;
    case "mulaw":
    case "ulaw":
    case "g711_ulaw":
    case "g711-mulaw":
    case "pcm_mulaw":
      return "pcm_mulaw";
    case "alaw":
    case "g711_alaw":
    case "g711-alaw":
    case "pcm_alaw":
      return "pcm_alaw";
    default:
      throw new Error(`Invalid Mistral realtime transcription encoding: ${normalized}`);
  }
}

function normalizeMistralRealtimeBaseUrl(value?: string): string {
  const raw = normalizeOptionalString(value ?? process.env.MISTRAL_REALTIME_BASE_URL);
  if (!raw) {
    return MISTRAL_REALTIME_DEFAULT_BASE_URL;
  }
  const url = new URL(raw);
  url.protocol =
    url.protocol === "http:" ? "ws:" : url.protocol === "https:" ? "wss:" : url.protocol;
  url.pathname = url.pathname.replace(/\/v1\/?$/, "").replace(/\/+$/, "");
  return url.toString().replace(/\/+$/, "");
}

function normalizeProviderConfig(config: RealtimeTranscriptionProviderConfig) {
  const raw = readNestedMistralConfig(config);
  return {
    apiKey: normalizeMistralApiKey(raw.apiKey),
    baseUrl: normalizeOptionalString(raw.baseUrl),
    model: normalizeOptionalString(raw.model ?? raw.sttModel),
    sampleRate: readFiniteNumber(raw.sampleRate ?? raw.sample_rate),
    encoding: normalizeMistralEncoding(raw.encoding),
    targetStreamingDelayMs: readFiniteNumber(
      raw.targetStreamingDelayMs ?? raw.target_streaming_delay_ms ?? raw.delayMs,
    ),
  };
}

function normalizeMistralApiKey(value: unknown): string | undefined {
  const resolved = normalizeResolvedSecretInputString({
    value,
    path: "plugins.entries.voice-call.config.streaming.providers.mistral.apiKey",
  });
  return normalizeSecretInput(resolved) || undefined;
}

async function resolveTalkModelKey(
  { cfg, surface }: { cfg?: OpenClawConfig; surface?: "talk" },
  baseUrl: string,
) {
  const mistral = cfg?.models?.providers?.mistral;
  if (
    surface !== "talk" ||
    cfg?.talk?.transcription?.provider?.trim().toLowerCase() !== "mistral" ||
    baseUrl !== MISTRAL_REALTIME_DEFAULT_BASE_URL ||
    !mistral ||
    !/^https:\/\/api\.mistral\.ai(?:\/v1)?\/?$/.test(mistral.baseUrl)
  ) {
    return undefined;
  }
  const key = normalizeSecretInput(
    resolveSecretInputString({
      value: mistral.apiKey,
      path: "models.providers.mistral.apiKey",
      mode: "inspect",
    }).value,
  );
  if (!key || isNonSecretApiKeyMarker(key)) {
    return undefined;
  }
  const { resolveDefaultAgentDir } = await import("openclaw/plugin-sdk/agent-harness-registration");
  const { resolveProviderAuthProfileMetadataAsync } =
    await import("openclaw/plugin-sdk/provider-auth-runtime");
  const profile = await resolveProviderAuthProfileMetadataAsync({
    cfg,
    agentDir: resolveDefaultAgentDir(cfg),
    provider: "mistral",
    profileId: key,
  });
  return profile.profileId ? undefined : key;
}

function readErrorDetail(event: MistralRealtimeTranscriptionEvent): string {
  const message = event.error?.message;
  if (typeof message === "string") {
    return message;
  }
  if (message && typeof message === "object") {
    return JSON.stringify(message);
  }
  if (typeof event.error?.code === "number") {
    return `Mistral realtime transcription error (${event.error.code})`;
  }
  return "Mistral realtime transcription error";
}

export function buildMistralRealtimeTranscriptionProvider({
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
  }) =>
    Boolean(
      normalizeProviderConfig(providerConfig).apiKey ||
      normalizeMistralApiKey(process.env.MISTRAL_API_KEY),
    );
  return {
    id: "mistral",
    label: "Mistral Realtime Transcription",
    aliases: ["mistral-realtime", "voxtral-realtime"],
    defaultModel: MISTRAL_REALTIME_DEFAULT_MODEL,
    autoSelectOrder: 45,
    resolveConfig: ({ rawConfig }) => normalizeProviderConfig(rawConfig),
    isConfigured,
    isConfiguredAsync: async (ctx) => {
      if (isConfigured(ctx)) {
        return true;
      }
      if (!ctx.selectedExplicitly) {
        return false;
      }
      return (
        (await isProviderAuthProfileConfiguredAsync({
          provider: "mistral",
          cfg: ctx.cfg,
          profileTypes: ["api_key"],
        })) ||
        Boolean(
          await resolveTalkModelKey(
            ctx,
            normalizeMistralRealtimeBaseUrl(normalizeProviderConfig(ctx.providerConfig).baseUrl),
          ),
        )
      );
    },
    createSession: (req) => {
      const config = normalizeProviderConfig(req.providerConfig);
      const directApiKey = config.apiKey || normalizeMistralApiKey(process.env.MISTRAL_API_KEY);
      const baseUrl = normalizeMistralRealtimeBaseUrl(config.baseUrl);
      let partialText = "";
      let partialBytes = 0;
      let hasFinalSegment = false;
      let terminal = false;

      const clearPartial = () => {
        partialText = "";
        partialBytes = 0;
      };

      const emitFinalTranscript = (text: string, source: "segment" | "terminal" | "pending") => {
        if (!text.trim() || (source === "pending" && !MISTRAL_REALTIME_SPEECH_CONTENT.test(text))) {
          return;
        }
        hasFinalSegment ||= source === "segment";
        req.onTranscript?.(text);
      };

      const failTerminal = (error: Error, transport: RealtimeTranscriptionWebSocketTransport) => {
        if (terminal) {
          return;
        }
        terminal = true;
        clearPartial();
        transport.closeNow();
        req.onError?.(error);
      };

      return createRealtimeTranscriptionWebSocketSession<MistralRealtimeTranscriptionEvent>({
        providerId: "mistral",
        callbacks: req,
        url: () => {
          const base = new URL(`${baseUrl}/`);
          const url = new URL("v1/audio/transcriptions/realtime", base);
          url.searchParams.set("model", config.model ?? MISTRAL_REALTIME_DEFAULT_MODEL);
          url.searchParams.set(
            "target_streaming_delay_ms",
            String(config.targetStreamingDelayMs ?? MISTRAL_REALTIME_DEFAULT_DELAY_MS),
          );
          return url.toString();
        },
        headers: async () => {
          const apiKey =
            directApiKey ||
            normalizeMistralApiKey(
              await resolveProviderAuthProfileApiKey({
                provider: "mistral",
                cfg: req.cfg,
                profileTypes: ["api_key"],
              }),
            ) ||
            (await resolveTalkModelKey(req, baseUrl));
          if (!apiKey) {
            throw new Error("Mistral API key missing");
          }
          return { Authorization: `Bearer ${apiKey}` };
        },
        connectTimeoutMessage: "Mistral realtime transcription connection timeout",
        reconnectLimitMessage: "Mistral realtime transcription reconnect limit reached",
        sendAudio: (audio, transport) => {
          transport.sendJson({
            type: "input_audio.append",
            audio: audio.toString("base64"),
          });
        },
        onClose: (transport) => {
          transport.sendJson({ type: "input_audio.flush" });
          transport.sendJson({ type: "input_audio.end" });
        },
        onMessage: (event, transport) => {
          if (terminal) {
            return;
          }
          if (event.type === "session.created") {
            clearPartial();
            hasFinalSegment = false;
            transport.sendJson({
              type: "session.update",
              session: {
                audio_format: {
                  encoding: config.encoding ?? MISTRAL_REALTIME_DEFAULT_ENCODING,
                  sample_rate: config.sampleRate ?? MISTRAL_REALTIME_DEFAULT_SAMPLE_RATE,
                },
              },
            });
            transport.markReady();
            return;
          }
          if (!transport.isReady() && event.type === "error") {
            transport.failConnect(new Error(readErrorDetail(event)));
            return;
          }
          switch (event.type) {
            case "transcription.text.delta":
              if (event.text) {
                const deltaBytes = measureTranscriptDeltaBytes(partialText, event.text);
                if (deltaBytes > MISTRAL_REALTIME_MAX_PARTIAL_TRANSCRIPT_BYTES - partialBytes) {
                  failTerminal(
                    new Error(MISTRAL_REALTIME_PARTIAL_TRANSCRIPT_OVERFLOW_MESSAGE),
                    transport,
                  );
                  return;
                }
                partialText += event.text;
                partialBytes += deltaBytes;
                req.onPartial?.(partialText);
              }
              return;
            case "transcription.segment":
              if (event.text?.trim()) {
                emitFinalTranscript(event.text, "segment");
                clearPartial();
              }
              return;
            case "transcription.done": {
              terminal = true;
              const source = hasFinalSegment ? "pending" : "terminal";
              const terminalText =
                source === "pending" ? partialText : event.text?.trim() ? event.text : partialText;
              clearPartial();
              try {
                emitFinalTranscript(terminalText, source);
              } finally {
                transport.closeNow();
              }
              return;
            }
            case "error":
              failTerminal(new Error(readErrorDetail(event)), transport);
            default:
          }
        },
      });
    },
  };
}
