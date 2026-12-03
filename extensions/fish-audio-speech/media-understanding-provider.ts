import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import type {
  AudioTranscriptionRequest,
  AudioTranscriptionResult,
  MediaUnderstandingProvider,
} from "openclaw/plugin-sdk/media-understanding";
import {
  assertOkOrThrowHttpError,
  postTranscriptionRequest,
  readProviderJsonObjectResponse,
  requireTranscriptionText,
  resolveAudioTranscriptionUploadFileName,
  resolveProviderHttpRequestConfig,
} from "openclaw/plugin-sdk/provider-http";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

const DEFAULT_FISH_AUDIO_STT_BASE_URL = "https://api.fish.audio";
const DEFAULT_FISH_AUDIO_STT_MODEL = "transcribe-2-pro";

/** Fish only accepts ISO 639-1 codes such as `nl`; `nl-NL` or `Dutch` can be rejected with 400. */
function normalizeFishLanguage(value?: string): string | undefined {
  const primary = normalizeOptionalString(value)?.split(/[-_]/u)[0]?.toLowerCase();
  return primary && /^[a-z]{2}$/u.test(primary) ? primary : undefined;
}

const SPEAKER_MARKER = /<\|speaker:(\d+)\|>\s*/gu;

/** A voice note has one speaker; Fish still prefixes `<|speaker:0|>`, which is noise in a chat
 * transcript. Keep markers only when the recording really has several speakers. */
function normalizeFishTranscript(text: string): string {
  const speakers = new Set([...text.matchAll(SPEAKER_MARKER)].map((match) => match[1]));
  return speakers.size > 1 ? text : text.replace(SPEAKER_MARKER, "").trim();
}

async function transcribeFishAudio(
  params: AudioTranscriptionRequest,
): Promise<AudioTranscriptionResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const model = normalizeOptionalString(params.model) ?? DEFAULT_FISH_AUDIO_STT_MODEL;
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
    resolveProviderHttpRequestConfig({
      baseUrl: params.baseUrl,
      defaultBaseUrl: DEFAULT_FISH_AUDIO_STT_BASE_URL,
      headers: params.headers,
      request: params.request,
      // Fish selects the ASR model with a header; a missing or misspelled value is
      // silently served and billed as the legacy model instead of failing.
      defaultHeaders: { Authorization: `Bearer ${params.apiKey}`, model },
      provider: "fish-audio",
      api: "fish-audio-asr",
      capability: "audio",
      transport: "media-understanding",
    });

  // Fish reads the recording from an `audio` part, not the OpenAI-style `file` part.
  const form = new FormData();
  form.append(
    "audio",
    new Blob([bufferToBlobPart(params.buffer)], {
      type: params.mime ?? "application/octet-stream",
    }),
    resolveAudioTranscriptionUploadFileName(params.fileName, params.mime),
  );
  const language = normalizeFishLanguage(params.language);
  if (language) {
    form.append("language", language);
  }
  // providerOptions (for example tag_audio_events=false or keyterms) become form fields;
  // the recording, model and language stay owned by this request. Fish reads a list such as
  // keyterms as one repeated field per item and rejects a comma inside a term.
  for (const [key, value] of Object.entries(params.query ?? {})) {
    if (value !== undefined && !["audio", "model", "language"].includes(key)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        form.append(key, String(item));
      }
    }
  }

  const { response, release } = await postTranscriptionRequest({
    url: `${baseUrl}/v1/asr`,
    headers,
    body: form,
    timeoutMs: params.timeoutMs,
    ...(params.signal ? { signal: params.signal } : {}),
    fetchFn,
    allowPrivateNetwork,
    dispatcherPolicy,
    auditContext: "fish-audio asr",
  });

  try {
    await assertOkOrThrowHttpError(response, "Fish Audio transcription failed", {
      requestHeaders: headers,
    });
    const payload = await readProviderJsonObjectResponse(
      response,
      "Fish Audio transcription failed",
      {
        requestHeaders: headers,
      },
    );
    return {
      text: normalizeFishTranscript(
        requireTranscriptionText(payload.text, "Fish Audio transcription response missing text"),
      ),
      model,
    };
  } finally {
    await release();
  }
}

/** Reuse the key an operator already configured for Fish Audio speech. */
function readSpeechApiKey(config: unknown): string | undefined {
  const tts = asOptionalRecord(asOptionalRecord(config)?.tts);
  const fish = asOptionalRecord(asOptionalRecord(tts?.providers)?.["fish-audio"]);
  const apiKey = fish?.apiKey;
  return typeof apiKey === "string" ? normalizeOptionalString(apiKey) : undefined;
}

export function buildFishAudioMediaUnderstandingProvider(): MediaUnderstandingProvider & {
  transcribeAudio: typeof transcribeFishAudio;
} {
  return {
    id: "fish-audio",
    capabilities: ["audio"],
    defaultModels: { audio: DEFAULT_FISH_AUDIO_STT_MODEL },
    // No autoPriority: the speech key, FISH_API_KEY and auth profiles never make
    // automatic selection send recordings to Fish. Like Deepgram, a
    // models.providers.fish-audio entry with a key does join the configured-provider
    // step of automatic audio selection (docs/nodes/audio.md).
    resolveAuth: ({ config }) => {
      const apiKey = readSpeechApiKey(config);
      return apiKey ? { kind: "api-key", apiKey, source: "tts.providers.fish-audio.apiKey" } : null;
    },
    transcribeAudio: transcribeFishAudio,
  };
}
