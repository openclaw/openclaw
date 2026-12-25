import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import type {
  SpeechProviderConfig,
  SpeechProviderPlugin,
  SpeechSynthesisRequest,
  SpeechTelephonySynthesisRequest,
} from "openclaw/plugin-sdk/speech";
import { createSpeechDirectiveParser } from "openclaw/plugin-sdk/speech-provider";
import {
  asOptionalRecord,
  normalizeOptionalString as trimToUndefined,
} from "openclaw/plugin-sdk/string-coerce-runtime";

// Plivo Text-to-Speech (Koyal): https://plivo.com/docs/models/text-to-speech/api/stream
const PLIVO_API_HOSTNAME = "api.plivo.com";
const PLIVO_API_BASE_URL = `https://${PLIVO_API_HOSTNAME}/v1/Account`;
const PLIVO_TTS_MODEL_ID = "koyal-v1";
// Hailey: female, American English.
export const DEFAULT_PLIVO_VOICE_ID = "lC7qzMoRE7SSjaNCVeff";

const PLIVO_LANGUAGES = [
  "auto",
  "en-US",
  "en-GB",
  "en-IN",
  "en-AU",
  "hi",
  "bn",
  "ta",
  "te",
  "mr",
  "gu",
  "kn",
] as const;
type PlivoLanguage = (typeof PLIVO_LANGUAGES)[number];

// Plivo auth IDs are 20 uppercase alphanumerics (MA... for main accounts, SA... for subaccounts).
const PLIVO_AUTH_ID_PATTERN = /^[A-Z0-9]{20}$/;

type PlivoOutputFormat =
  | { container: "wav"; encoding: "pcm_s16le"; sample_rate: 24_000 }
  | { container: "mp3"; encoding: "mp3"; sample_rate: 44_100 }
  | { container: "raw"; encoding: "pcm_mulaw"; sample_rate: 8_000 };

const WAV_24K: PlivoOutputFormat = { container: "wav", encoding: "pcm_s16le", sample_rate: 24_000 };
const MP3_44K: PlivoOutputFormat = { container: "mp3", encoding: "mp3", sample_rate: 44_100 };
const ULAW_8K: PlivoOutputFormat = { container: "raw", encoding: "pcm_mulaw", sample_rate: 8_000 };

type PlivoProviderConfig = {
  authId?: string;
  apiKey?: string;
  voiceId: string;
  language?: PlivoLanguage;
  pace?: number;
};

function normalizeLanguage(value: unknown): PlivoLanguage | undefined {
  const raw = trimToUndefined(value);
  if (!raw) {
    return undefined;
  }
  const match = PLIVO_LANGUAGES.find((code) => code.toLowerCase() === raw.toLowerCase());
  if (!match) {
    throw new Error(`Plivo TTS language must be one of: ${PLIVO_LANGUAGES.join(", ")}`);
  }
  return match;
}

function normalizePace(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  const pace = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(pace) || pace < 0.7 || pace > 1.2) {
    throw new Error("Plivo TTS pace must be a number from 0.7 to 1.2");
  }
  return pace;
}

function normalizePlivoProviderConfig(rawConfig: Record<string, unknown>): PlivoProviderConfig {
  const providers = asOptionalRecord(rawConfig.providers);
  const raw = asOptionalRecord(providers?.plivo);
  return {
    authId: trimToUndefined(raw?.authId),
    // The auth token stays in the shared apiKey slot: host SecretRef resolution covers it, and
    // the host passes this normalized config back through readPlivoProviderConfig.
    apiKey: normalizeResolvedSecretInputString({
      value: raw?.apiKey,
      path: "tts.providers.plivo.apiKey",
    }),
    voiceId: trimToUndefined(raw?.voiceId) ?? DEFAULT_PLIVO_VOICE_ID,
    language: normalizeLanguage(raw?.language),
    pace: normalizePace(raw?.pace),
  };
}

function readPlivoProviderConfig(config: SpeechProviderConfig): PlivoProviderConfig {
  return normalizePlivoProviderConfig({
    providers: { plivo: { ...config, apiKey: trimToUndefined(config.apiKey) } },
  });
}

function resolvePlivoAuthToken(config: Pick<PlivoProviderConfig, "apiKey">): string | undefined {
  // `openclaw infer tts` fills apiKey from the first Plivo variable it finds, the auth ID.
  if (config.apiKey && !PLIVO_AUTH_ID_PATTERN.test(config.apiKey)) {
    return config.apiKey;
  }
  return trimToUndefined(process.env.PLIVO_AUTH_TOKEN);
}

function resolvePlivoCredentials(
  config: Pick<PlivoProviderConfig, "authId" | "apiKey">,
): { authId: string; authToken: string } | undefined {
  const authId = config.authId ?? trimToUndefined(process.env.PLIVO_AUTH_ID);
  const authToken = resolvePlivoAuthToken(config);
  if (!authId || !authToken || !PLIVO_AUTH_ID_PATTERN.test(authId)) {
    return undefined;
  }
  return { authId, authToken };
}

function requirePlivoCredentials(config: Pick<PlivoProviderConfig, "authId" | "apiKey">) {
  const credentials = resolvePlivoCredentials(config);
  if (credentials) {
    return credentials;
  }
  assertPlivoAuthIdFormat(config);
  throw new Error("Plivo auth ID and auth token missing (PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN)");
}

function assertPlivoAuthIdFormat(config: Pick<PlivoProviderConfig, "authId">): void {
  const authId = config.authId ?? trimToUndefined(process.env.PLIVO_AUTH_ID);
  if (authId && !PLIVO_AUTH_ID_PATTERN.test(authId)) {
    throw new Error("Plivo auth ID is invalid: expected 20 uppercase letters and digits");
  }
}

function basicAuthHeader(credentials: { authId: string; authToken: string }): string {
  return `Basic ${Buffer.from(`${credentials.authId}:${credentials.authToken}`).toString("base64")}`;
}

/**
 * Plivo streams WAV, so the RIFF and data chunk sizes in the 44-byte header are
 * placeholders. Fill them in once the whole body has arrived.
 */
export function finalizeStreamedWav(buffer: Buffer): Buffer {
  if (
    buffer.length < 44 ||
    buffer.toString("ascii", 0, 4) !== "RIFF" ||
    buffer.toString("ascii", 8, 12) !== "WAVE" ||
    buffer.toString("ascii", 36, 40) !== "data"
  ) {
    return buffer;
  }
  const out = Buffer.from(buffer);
  out.writeUInt32LE(out.length - 8, 4);
  out.writeUInt32LE(out.length - 44, 40);
  return out;
}

async function synthesizePlivo(
  req: SpeechSynthesisRequest | SpeechTelephonySynthesisRequest,
  outputFormat: PlivoOutputFormat,
): Promise<Buffer> {
  const config = readPlivoProviderConfig(req.providerConfig);
  const credentials = requirePlivoCredentials(config);
  const { resolveGeneratedMediaMaxBytes } =
    await import("openclaw/plugin-sdk/media-generation-runtime");
  const { assertOkOrThrowProviderError, readProviderBinaryResponse } =
    await import("openclaw/plugin-sdk/provider-http");
  const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");

  const voiceId = trimToUndefined(req.providerOverrides?.voiceId) ?? config.voiceId;
  const language =
    normalizeLanguage(req.providerOverrides?.language) ?? config.language ?? undefined;
  const authorization = basicAuthHeader(credentials);
  const body: Record<string, unknown> = {
    model_id: PLIVO_TTS_MODEL_ID,
    voice_id: voiceId,
    text: req.text,
    output_format: outputFormat,
  };
  // The API rejects null fields, so only send what is set.
  if (language) {
    body.language = language;
  }
  if (config.pace !== undefined) {
    body.pace = config.pace;
  }

  const { response, release } = await fetchWithSsrFGuard({
    url: `${PLIVO_API_BASE_URL}/${credentials.authId}/TTS/`,
    init: {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
    timeoutMs: req.timeoutMs,
    signal: req.signal,
    requireHttps: true,
    policy: { hostnameAllowlist: [PLIVO_API_HOSTNAME] },
    auditContext: "plivo.tts",
  });

  try {
    await assertOkOrThrowProviderError(response, "Plivo TTS API error", {
      requestHeaders: { Authorization: authorization },
    });
    const audio = await readProviderBinaryResponse(response, "Plivo TTS API error", "audio", {
      maxBytes: resolveGeneratedMediaMaxBytes(req.cfg, "audio"),
      onOverflow: ({ maxBytes }) => new Error(`Plivo TTS audio response exceeds ${maxBytes} bytes`),
    });
    return outputFormat.container === "wav" ? finalizeStreamedWav(audio) : audio;
  } finally {
    await release();
  }
}

async function listPlivoVoices(config: PlivoProviderConfig, timeoutMs?: number) {
  const credentials = requirePlivoCredentials(config);
  const { assertOkOrThrowProviderError } = await import("openclaw/plugin-sdk/provider-http");
  const { fetchWithSsrFGuard } = await import("openclaw/plugin-sdk/ssrf-runtime");
  const authorization = basicAuthHeader(credentials);
  const { response, release } = await fetchWithSsrFGuard({
    url: `${PLIVO_API_BASE_URL}/${credentials.authId}/TTS/Voices/`,
    init: { method: "GET", headers: { Authorization: authorization } },
    timeoutMs,
    requireHttps: true,
    policy: { hostnameAllowlist: [PLIVO_API_HOSTNAME] },
    auditContext: "plivo.tts.voices",
  });
  try {
    await assertOkOrThrowProviderError(response, "Plivo TTS voices API error", {
      requestHeaders: { Authorization: authorization },
    });
    const payload = asOptionalRecord(await response.json());
    const objects: unknown[] = Array.isArray(payload?.objects) ? payload.objects : [];
    return objects.flatMap((entry) => {
      const voice = asOptionalRecord(entry);
      if (!voice) {
        return [];
      }
      const id = trimToUndefined(voice.voice_id);
      if (!id) {
        return [];
      }
      const name = trimToUndefined(voice.name) ?? id;
      const languages = Array.isArray(voice.languages)
        ? voice.languages.filter((code): code is string => typeof code === "string")
        : [];
      return [{ id, name: languages.length > 0 ? `${name} (${languages.join(", ")})` : name }];
    });
  } finally {
    await release();
  }
}

function isPlivoProviderConfigured(config: SpeechProviderConfig): boolean {
  try {
    return resolvePlivoCredentials(readPlivoProviderConfig(config)) !== undefined;
  } catch {
    // Provider selection is a predicate; synthesis reports the precise config error.
    return false;
  }
}

const parseDirectiveToken = createSpeechDirectiveParser({
  voiceId: ["allowVoice", ["voice", "voice_id", "voiceid", "plivo_voice", "plivovoice"]],
});

export function buildPlivoSpeechProvider(): SpeechProviderPlugin {
  const isConfigured: NonNullable<SpeechProviderPlugin["isConfigured"]> = ({ providerConfig }) =>
    isPlivoProviderConfigured(providerConfig);
  return {
    id: "plivo",
    label: "Plivo (Koyal)",
    autoSelectOrder: 30,
    resolveConfig: ({ rawConfig }) => normalizePlivoProviderConfig(rawConfig),
    parseDirectiveToken,
    listVoices: async (req) =>
      listPlivoVoices(readPlivoProviderConfig(req.providerConfig ?? {}), req.timeoutMs),
    // Retained for synchronous SDK consumers through 2026-12-31.
    isConfigured,
    isConfiguredAsync: async (ctx) => {
      if (isConfigured(ctx)) {
        return true;
      }
      // The host reports this error for the provider and moves on. Returning false would only
      // say "not configured". Automatic selection treats both as unavailable.
      const config = readPlivoProviderConfig(ctx.providerConfig);
      if (resolvePlivoAuthToken(config)) {
        assertPlivoAuthIdFormat(config);
      }
      return false;
    },
    synthesize: async (req) => {
      // Koyal has no Opus output, so voice notes go out as MP3 rather than a native voice note.
      if (req.target === "voice-note") {
        return {
          audioBuffer: await synthesizePlivo(req, MP3_44K),
          outputFormat: "mp3",
          fileExtension: ".mp3",
          voiceCompatible: false,
        };
      }
      return {
        audioBuffer: await synthesizePlivo(req, WAV_24K),
        outputFormat: "wav",
        fileExtension: ".wav",
        voiceCompatible: false,
      };
    },
    synthesizeTelephony: async (req) => ({
      audioBuffer: await synthesizePlivo(req, ULAW_8K),
      outputFormat: "ulaw_8000",
      sampleRate: 8_000,
    }),
  };
}
