import { resolveMediaUnderstandingString } from "../../packages/media-understanding-common/src/openai-compatible-video.js";
import type { AudioTranscriptionResult } from "../../packages/media-understanding-common/src/types.js";
import { OPENAI_AUDIO_TRANSCRIPTIONS_API } from "./openai-audio-api.js";
// OpenAI-compatible audio transcription adapter for providers exposing the
// /audio/transcriptions API shape.
import {
  assertOkOrThrowHttpError,
  buildAudioTranscriptionFormData,
  buildOpenAiCompatibleAuthHeaders,
  postTranscriptionRequest,
  readProviderJsonObjectResponse,
  resolveProviderHttpRequestConfig,
  requireTranscriptionText,
} from "./shared.js";
import type { AudioTranscriptionRequest } from "./types.js";

/** Sends an OpenAI-compatible audio transcription request and returns validated text output. */
export async function transcribeOpenAiCompatibleAudio(
  params: AudioTranscriptionRequest & {
    defaultBaseUrl: string;
    defaultModel: string;
    provider?: string;
    /** Form field that carries `language`; some models take a `languages[]` list instead. */
    languageField?: "language" | "languages[]";
  },
): Promise<AudioTranscriptionResult> {
  const fetchFn = params.fetchFn ?? fetch;
  const { baseUrl, allowPrivateNetwork, headers, dispatcherPolicy } =
    resolveProviderHttpRequestConfig({
      baseUrl: params.baseUrl,
      defaultBaseUrl: params.defaultBaseUrl,
      headers: params.headers,
      request: params.request,
      defaultHeaders: buildOpenAiCompatibleAuthHeaders(params),
      provider: params.provider,
      api: OPENAI_AUDIO_TRANSCRIPTIONS_API,
      capability: "audio",
      transport: "media-understanding",
    });
  const url = `${baseUrl}/audio/transcriptions`;

  const model = resolveMediaUnderstandingString(params.model, params.defaultModel);
  // Keep multipart construction centralized so provider tests cover filename and MIME behavior.
  const form = buildAudioTranscriptionFormData({
    buffer: params.buffer,
    fileName: params.fileName,
    mime: params.mime,
    fields: {
      model,
      [params.languageField ?? "language"]: params.language,
      prompt: params.prompt,
      // LiteLLM can default to verbose_json, which GPT Transcribe rejects.
      response_format:
        params.provider === "openai" && /(?:^|\/)gpt-transcribe(?:-[^/]*)?$/.test(model)
          ? "json"
          : undefined,
    },
  });

  const { response: res, release } = await postTranscriptionRequest({
    url,
    headers,
    body: form,
    timeoutMs: params.timeoutMs,
    ...(params.signal ? { signal: params.signal } : {}),
    fetchFn,
    pinDns: false,
    allowPrivateNetwork,
    dispatcherPolicy,
  });

  try {
    await assertOkOrThrowHttpError(res, "Audio transcription failed", { requestHeaders: headers });

    const payload = await readProviderJsonObjectResponse(res, "Audio transcription failed", {
      requestHeaders: headers,
    });
    const text = requireTranscriptionText(
      payload.text,
      "Audio transcription response missing text",
    );
    return { text, model };
  } finally {
    await release();
  }
}
