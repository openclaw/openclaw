import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import type {
  SpeechProviderConfig,
  SpeechProviderPlugin,
  SpeechSynthesisRequest,
  SpeechTelephonySynthesisRequest,
} from "openclaw/plugin-sdk/speech";
import {
  canUseSpeechModelApiKey,
  buildGradiumSpeechRequestBody,
  createSpeechDirectiveParser,
  DEFAULT_GRADIUM_VOICE_ID,
  resolveGradiumSpeechPlaybackFormat,
  resolveSpeechProviderApiKey,
} from "openclaw/plugin-sdk/speech-provider";
import {
  asOptionalRecord,
  normalizeOptionalString as trimToUndefined,
} from "openclaw/plugin-sdk/string-coerce-runtime";

const DEFAULT_GRADIUM_BASE_URL = "https://api.gradium.ai";
const GRADIUM_API_HOSTNAME = "api.gradium.ai";

const GRADIUM_VOICES = [
  { id: "YTpq7expH9539ERJ", name: "Emma" },
  { id: "LFZvm12tW_z0xfGo", name: "Kent" },
  { id: "Eu9iL_CYe8N-Gkx_", name: "Tiffany" },
  { id: "2H4HY2CBNyJHBCrP", name: "Christina" },
  { id: "jtEKaLYNn6iif5PR", name: "Sydney" },
  { id: "KWJiFWu2O9nMPYcR", name: "John" },
  { id: "3jUdJyOi9pgbxBTK", name: "Arthur" },
] as const;

function normalizeGradiumBaseUrl(baseUrl?: string): string {
  const raw = baseUrl?.trim() || DEFAULT_GRADIUM_BASE_URL;
  const url = URL.parse(raw);
  if (!url) {
    throw new Error("Gradium baseUrl must be a valid https URL");
  }

  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";

  if (url.protocol !== "https:") {
    throw new Error("Gradium baseUrl must use https");
  }
  if (url.hostname.toLowerCase() !== GRADIUM_API_HOSTNAME) {
    throw new Error("Gradium baseUrl must target api.gradium.ai");
  }

  return url.toString().replace(/\/+$/, "");
}

function normalizeGradiumProviderConfig(rawConfig: Record<string, unknown>) {
  const providers = asOptionalRecord(rawConfig.providers);
  const raw = asOptionalRecord(providers?.gradium);
  return {
    apiKey: normalizeResolvedSecretInputString({
      value: raw?.apiKey,
      path: "tts.providers.gradium.apiKey",
    }),
    baseUrl: normalizeGradiumBaseUrl(trimToUndefined(raw?.baseUrl)),
    voiceId: trimToUndefined(raw?.voiceId) ?? DEFAULT_GRADIUM_VOICE_ID,
  };
}

function readGradiumProviderConfig(config: SpeechProviderConfig) {
  return normalizeGradiumProviderConfig({
    providers: { gradium: { ...config, apiKey: trimToUndefined(config.apiKey) } },
  });
}

function resolveGradiumApiKey(configApiKey: unknown): string | undefined {
  return resolveSpeechProviderApiKey(trimToUndefined(configApiKey), process.env.GRADIUM_API_KEY);
}

async function synthesizeGradium(
  req: SpeechSynthesisRequest | SpeechTelephonySynthesisRequest,
  outputFormat: "wav" | "opus" | "ulaw_8000",
): Promise<Buffer> {
  const config = readGradiumProviderConfig(req.providerConfig);
  const apiKey = resolveGradiumApiKey(config.apiKey);
  if (!apiKey) {
    throw new Error("Gradium API key missing");
  }
  const { resolveGeneratedMediaMaxBytes } =
    await import("openclaw/plugin-sdk/media-generation-runtime");
  const text = req.text;
  const voiceId = trimToUndefined(req.providerOverrides?.voiceId) ?? config.voiceId;
  const timeoutMs = req.timeoutMs;
  const maxBytes = resolveGeneratedMediaMaxBytes(req.cfg, "audio");
  const url = `${config.baseUrl}/api/post/speech/tts`;
  const { assertOkOrThrowProviderError, readProviderBinaryResponse } =
    await import("openclaw/plugin-sdk/provider-http");
  const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");

  const { response, release } = await fetchWithSsrFGuard({
    url,
    init: {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        buildGradiumSpeechRequestBody({
          text,
          voiceId,
          outputFormat,
        }),
      ),
    },
    timeoutMs,
    signal: req.signal,
    requireHttps: true,
    policy: { hostnameAllowlist: [GRADIUM_API_HOSTNAME] },
    auditContext: "gradium.tts",
  });

  try {
    await assertOkOrThrowProviderError(response, "Gradium API error", {
      requestHeaders: { "x-api-key": apiKey },
    });

    return await readProviderBinaryResponse(response, "Gradium API error", "audio", {
      maxBytes,
      onOverflow: ({ maxBytes: maxBytesLocal }) =>
        new Error(`Gradium TTS audio response exceeds ${maxBytesLocal} bytes`),
    });
  } finally {
    await release();
  }
}

function isGradiumProviderConfigured(config: SpeechProviderConfig): boolean {
  const apiKey = resolveGradiumApiKey(config.apiKey);
  if (!apiKey) {
    return false;
  }
  try {
    normalizeGradiumBaseUrl(trimToUndefined(config.baseUrl));
    return true;
  } catch {
    return false;
  }
}

const parseDirectiveToken = createSpeechDirectiveParser({
  voiceId: ["allowVoice", ["voice", "voice_id", "voiceid", "gradium_voice", "gradiumvoice"]],
});

export function buildGradiumSpeechProvider(): SpeechProviderPlugin {
  const isConfigured: NonNullable<SpeechProviderPlugin["isConfigured"]> = ({ providerConfig }) =>
    isGradiumProviderConfigured(providerConfig);
  return {
    id: "gradium",
    label: "Gradium",
    autoSelectOrder: 30,
    voices: GRADIUM_VOICES.map((v) => v.id),
    resolveConfig: ({ rawConfig }) => normalizeGradiumProviderConfig(rawConfig),
    canUseSavedModelApiKey: ({ cfg, providerConfig }, operation) =>
      operation === "synthesis"
        ? canUseSpeechModelApiKey({
            cfg,
            provider: "gradium",
            baseUrl: readGradiumProviderConfig(providerConfig).baseUrl,
            defaultBaseUrl: DEFAULT_GRADIUM_BASE_URL,
            normalizeBaseUrl: normalizeGradiumBaseUrl,
          })
        : undefined,
    parseDirectiveToken,
    listVoices: async () => GRADIUM_VOICES.map((v) => ({ id: v.id, name: v.name })),
    isConfigured,
    isConfiguredAsync: async (ctx) => isConfigured(ctx),
    synthesize: async (req) => {
      const outputFormat = resolveGradiumSpeechPlaybackFormat(req.target);
      const audioBuffer = await synthesizeGradium(req, outputFormat);
      return {
        audioBuffer,
        outputFormat,
        fileExtension: `.${outputFormat}`,
        voiceCompatible: outputFormat === "opus",
      };
    },
    synthesizeTelephony: async (req) => ({
      audioBuffer: await synthesizeGradium(req, "ulaw_8000"),
      outputFormat: "ulaw_8000",
      sampleRate: 8_000,
    }),
  };
}
