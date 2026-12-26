import type {
  AudioTranscriptionRequest,
  AudioTranscriptionResult,
  MediaUnderstandingProvider,
  VideoDescriptionRequest,
  VideoDescriptionResult,
} from "openclaw/plugin-sdk/media-understanding";
import {
  assertOkOrThrowProviderError,
  postJsonRequest,
  readProviderJsonResponse,
  resolveGoogleVertexOrigin,
  resolveProviderHttpRequestConfig,
  type ProviderRequestTransportOverrides,
} from "openclaw/plugin-sdk/provider-http";
import type { GoogleGenerateContentResponse } from "./generate-content-response.js";
import {
  createGoogleMediaUnderstandingProviderMetadata,
  createGoogleVertexMediaUnderstandingProviderMetadata,
  GOOGLE_MEDIA_UNDERSTANDING_DEFAULT_MODELS,
  GOOGLE_VERTEX_MEDIA_UNDERSTANDING_DEFAULT_MODELS,
} from "./generation-provider-metadata.js";
import { resolveGoogleGenerativeAiHttpRequestConfig } from "./http-request.js";
import { normalizeGoogleModelId } from "./model-id.js";
import { GOOGLE_BATCH_TRANSCRIPTION_DEFAULTS } from "./model-profiles/batch-transcription.generated.js";
import {
  normalizeGoogleVertexEndpointBaseUrl,
  resolveGoogleVertexLocationId,
  resolveGoogleVertexProjectId,
} from "./src/google-api-base-url.js";
import { isGoogleVertexCredentialsMarker } from "./vertex-adc-config.js";
import { resolveGoogleVertexAuthorizedUserHeaders } from "./vertex-adc.js";

const DEFAULT_GOOGLE_VIDEO_PROMPT = "Describe the video.";

type GeminiThinkingConfig = { thinkingLevel?: string; thinkingBudget?: number };

function resolveGeminiThinkingConfig(
  query: AudioTranscriptionRequest["query"],
): GeminiThinkingConfig | undefined {
  const thinkingLevel =
    typeof query?.thinkingLevel === "string" ? query.thinkingLevel.trim() : undefined;
  const thinkingBudget =
    typeof query?.thinkingBudget === "number" && Number.isFinite(query.thinkingBudget)
      ? query.thinkingBudget
      : undefined;
  if (!thinkingLevel && thinkingBudget === undefined) {
    return undefined;
  }
  if (thinkingLevel && thinkingBudget !== undefined) {
    throw new Error(
      `Google audio transcription: providerOptions.google sets both thinkingLevel ("${thinkingLevel}") and thinkingBudget (${thinkingBudget}); Gemini accepts only one. Remove one of them (check tools.media.audio defaults and the tools.media.models[] entry).`,
    );
  }
  return {
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
  };
}

function buildGeminiInlineMediaPromptConfig(params: {
  model: string;
  prompt?: string;
  defaultPrompt: string;
  language?: string;
}): {
  prompt: string;
  generationConfig?: { audioTranscriptionConfig: { languageCodes: string[] } };
} {
  const language = params.language?.trim();
  const transcribe = params.model === "gemini-transcribe-1";
  const instruction = params.prompt?.trim() || params.defaultPrompt;
  const prompt =
    language && !transcribe ? `${instruction}\nTranscription language: ${language}.` : instruction;
  return {
    prompt,
    ...(transcribe && language && language !== "auto"
      ? { generationConfig: { audioTranscriptionConfig: { languageCodes: [language] } } }
      : {}),
  };
}

function extractGeminiGenerateContentText(
  payload: GoogleGenerateContentResponse,
  missingTextError: string,
): string {
  const parts = payload.candidates?.[0]?.content?.parts ?? [];
  const text = parts
    .map((part) => (part?.audioTranscription?.text ?? part?.text)?.trim())
    .filter(Boolean)
    .join("\n");
  if (!text) {
    throw new Error(missingTextError);
  }
  return text;
}

async function generateGeminiInlineDataText(params: {
  buffer: Buffer;
  mime?: string;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  request?: ProviderRequestTransportOverrides;
  model?: string;
  prompt?: string;
  language?: string;
  query?: AudioTranscriptionRequest["query"];
  timeoutMs: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  defaultModel: string;
  defaultPrompt: string;
  defaultMime: string;
  httpErrorLabel: string;
  missingTextError: string;
}): Promise<{ text: string; model: string }> {
  const fetchFn = params.fetchFn ?? fetch;
  const requestedModel = params.model?.trim();
  const model = requestedModel ? normalizeGoogleModelId(requestedModel) : params.defaultModel;
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
    resolveGoogleGenerativeAiHttpRequestConfig({
      apiKey: params.apiKey,
      baseUrl: params.baseUrl,
      headers: params.headers,
      request: params.request,
      capability: params.defaultMime.startsWith("audio/") ? "audio" : "video",
      transport: "media-understanding",
    });
  const url = `${baseUrl}/models/${model}:generateContent`;

  const { prompt, generationConfig } = buildGeminiInlineMediaPromptConfig({
    model,
    prompt: params.prompt,
    defaultPrompt: params.defaultPrompt,
    language: params.language,
  });
  const thinkingConfig = resolveGeminiThinkingConfig(params.query);
  const requestGenerationConfig =
    generationConfig || thinkingConfig
      ? { ...generationConfig, ...(thinkingConfig ? { thinkingConfig } : {}) }
      : undefined;

  const body = {
    ...(requestGenerationConfig ? { generationConfig: requestGenerationConfig } : {}),
    contents: [
      {
        role: "user",
        parts: [
          { text: prompt },
          {
            inline_data: {
              mime_type: params.mime ?? params.defaultMime,
              data: params.buffer.toString("base64"),
            },
          },
        ],
      },
    ],
  };

  const { response: res, release } = await postJsonRequest({
    url,
    headers,
    body,
    timeoutMs: params.timeoutMs,
    ...(params.signal ? { signal: params.signal } : {}),
    fetchFn,
    allowPrivateNetwork,
    dispatcherPolicy,
  });

  try {
    await assertOkOrThrowProviderError(res, params.httpErrorLabel, { requestHeaders: headers });

    const payload = await readProviderJsonResponse<GoogleGenerateContentResponse>(
      res,
      params.httpErrorLabel,
      { requestHeaders: headers },
    );
    const text = extractGeminiGenerateContentText(payload, params.missingTextError);
    return { text, model };
  } finally {
    await release();
  }
}

export async function transcribeGoogleVertexAudio(
  params: AudioTranscriptionRequest,
): Promise<AudioTranscriptionResult> {
  const project = resolveGoogleVertexProjectId();
  if (!project) {
    throw new Error(
      "Vertex AI media understanding requires a project ID. Set GOOGLE_CLOUD_PROJECT or GCLOUD_PROJECT.",
    );
  }
  const location = resolveGoogleVertexLocationId({ baseUrl: params.baseUrl });
  if (!location) {
    throw new Error(
      "Vertex AI media understanding requires a location. Set a Vertex baseUrl or GOOGLE_CLOUD_LOCATION.",
    );
  }
  const requestedModel = params.model?.trim();
  const model = requestedModel
    ? normalizeGoogleModelId(requestedModel)
    : GOOGLE_VERTEX_MEDIA_UNDERSTANDING_DEFAULT_MODELS.audio;
  const origin = resolveGoogleVertexOrigin(location);
  const configuredBaseUrl =
    params.baseUrl && !params.baseUrl.includes("{location}") ? params.baseUrl : undefined;
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
    resolveProviderHttpRequestConfig({
      baseUrl: configuredBaseUrl,
      defaultBaseUrl: origin,
      headers: params.headers,
      request: params.request,
      provider: "google-vertex",
      api: "google-vertex",
      capability: "audio",
      transport: "media-understanding",
    });

  const explicitAuth = params.request?.auth;
  const usesExplicitApiKeyHeader =
    explicitAuth?.mode === "header" && explicitAuth.headerName.toLowerCase() === "x-goog-api-key";
  if (!usesExplicitApiKeyHeader) {
    headers.delete("x-goog-api-key");
  }
  const hasExplicitRequestAuth =
    explicitAuth?.mode === "authorization-bearer" ||
    explicitAuth?.mode === "header" ||
    headers.has("authorization");
  if (!hasExplicitRequestAuth) {
    const authHeaders = isGoogleVertexCredentialsMarker(params.apiKey)
      ? await resolveGoogleVertexAuthorizedUserHeaders(params.fetchFn)
      : { "x-goog-api-key": params.apiKey };
    for (const [name, value] of Object.entries(authHeaders)) {
      if (!headers.has(name)) {
        headers.set(name, value);
      }
    }
  }

  const url =
    `${normalizeGoogleVertexEndpointBaseUrl(baseUrl, { preserveProxyPath: true })}/v1/projects/${encodeURIComponent(project)}` +
    `/locations/${encodeURIComponent(location)}/publishers/google/models/` +
    `${encodeURIComponent(model)}:generateContent`;
  const { prompt, generationConfig } = buildGeminiInlineMediaPromptConfig({
    model,
    prompt: params.prompt,
    defaultPrompt: GOOGLE_BATCH_TRANSCRIPTION_DEFAULTS.prompt.text,
    language: params.language,
  });
  const body = {
    ...(generationConfig ? { generationConfig } : {}),
    contents: [
      {
        role: "user",
        parts: [
          { text: prompt },
          {
            inlineData: {
              mimeType: params.mime ?? "audio/wav",
              data: params.buffer.toString("base64"),
            },
          },
        ],
      },
    ],
  };

  const { response: res, release } = await postJsonRequest({
    url,
    headers,
    body,
    timeoutMs: params.timeoutMs,
    ...(params.signal ? { signal: params.signal } : {}),
    fetchFn: params.fetchFn ?? fetch,
    allowPrivateNetwork,
    dispatcherPolicy,
  });
  try {
    await assertOkOrThrowProviderError(res, "Vertex audio transcription failed", {
      requestHeaders: headers,
    });
    const payload = await readProviderJsonResponse<GoogleGenerateContentResponse>(
      res,
      "Vertex audio transcription failed",
      { requestHeaders: headers },
    );
    const text = extractGeminiGenerateContentText(
      payload,
      "Vertex audio transcription response missing text",
    );
    return { text, model };
  } finally {
    await release();
  }
}

export async function transcribeGeminiAudio(
  params: AudioTranscriptionRequest,
): Promise<AudioTranscriptionResult> {
  return await generateGeminiInlineDataText({
    ...params,
    defaultModel: GOOGLE_MEDIA_UNDERSTANDING_DEFAULT_MODELS.audio,
    defaultPrompt: GOOGLE_BATCH_TRANSCRIPTION_DEFAULTS.prompt.text,
    defaultMime: "audio/wav",
    httpErrorLabel: "Audio transcription failed",
    missingTextError: "Audio transcription response missing text",
  });
}

export async function describeGeminiVideo(
  params: VideoDescriptionRequest,
): Promise<VideoDescriptionResult> {
  return await generateGeminiInlineDataText({
    ...params,
    defaultModel: GOOGLE_MEDIA_UNDERSTANDING_DEFAULT_MODELS.video,
    defaultPrompt: DEFAULT_GOOGLE_VIDEO_PROMPT,
    defaultMime: "video/mp4",
    httpErrorLabel: "Video description failed",
    missingTextError: "Video description response missing text",
  });
}

export const googleMediaUnderstandingProvider = {
  ...createGoogleMediaUnderstandingProviderMetadata(),
  transcribeAudio: transcribeGeminiAudio,
  describeVideo: describeGeminiVideo,
} satisfies MediaUnderstandingProvider;

export const googleVertexMediaUnderstandingProvider = {
  ...createGoogleVertexMediaUnderstandingProviderMetadata(),
  transcribeAudio: transcribeGoogleVertexAudio,
} satisfies MediaUnderstandingProvider;
