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
  type ProviderRequestTransportOverrides,
} from "openclaw/plugin-sdk/provider-http";
import type { GoogleGenerateContentResponse } from "./generate-content-response.js";
import {
  createGoogleMediaUnderstandingProviderMetadata,
  GOOGLE_MEDIA_UNDERSTANDING_DEFAULT_MODELS,
} from "./generation-provider-metadata.js";
import { resolveGoogleGenerativeAiHttpRequestConfig } from "./http-request.js";
import { normalizeGoogleModelId } from "./model-id.js";

const DEFAULT_GOOGLE_AUDIO_PROMPT = "Transcribe the audio.";
const DEFAULT_GOOGLE_VIDEO_PROMPT = "Describe the video.";

type GeminiThinkingConfig = { thinkingLevel?: string; thinkingBudget?: number };

// Maps tools.media providerOptions.google.{thinkingLevel,thinkingBudget} onto
// generationConfig.thinkingConfig. Other keys are ignored. Gemini rejects a
// request that sets both, which can happen when tools.media.audio defaults set
// one and a tools.media.models[] entry sets the other, so refuse it up front.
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

async function generateGeminiInlineDataText(params: {
  buffer: Buffer;
  mime?: string;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  request?: ProviderRequestTransportOverrides;
  model?: string;
  prompt?: string;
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

  const prompt = params.prompt?.trim() || params.defaultPrompt;
  const thinkingConfig = resolveGeminiThinkingConfig(params.query);

  const body = {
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
    ...(thinkingConfig ? { generationConfig: { thinkingConfig } } : {}),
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
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .map((part) => part?.text?.trim())
      .filter(Boolean)
      .join("\n");
    if (!text) {
      throw new Error(params.missingTextError);
    }
    return { text, model };
  } finally {
    await release();
  }
}

export async function transcribeGeminiAudio(
  params: AudioTranscriptionRequest,
): Promise<AudioTranscriptionResult> {
  const language = params.language?.trim();
  return await generateGeminiInlineDataText({
    ...params,
    prompt: language
      ? `${params.prompt?.trim() || DEFAULT_GOOGLE_AUDIO_PROMPT}\nTranscription language: ${language}.`
      : params.prompt,
    defaultModel: GOOGLE_MEDIA_UNDERSTANDING_DEFAULT_MODELS.audio,
    defaultPrompt: DEFAULT_GOOGLE_AUDIO_PROMPT,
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
