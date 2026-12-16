import {
  extensionForMime,
  getFileExtension,
  normalizeMimeType,
} from "openclaw/plugin-sdk/media-mime";
import type {
  AudioTranscriptionConfigContext,
  AudioTranscriptionRequest,
  MediaUnderstandingProvider,
} from "openclaw/plugin-sdk/media-understanding";
import { transcribeOpenAiCompatibleAudio } from "openclaw/plugin-sdk/media-understanding";
import {
  findNormalizedProviderValue,
  hasConfiguredSecretInput,
} from "openclaw/plugin-sdk/provider-auth";
import {
  collectProviderApiKeysForExecution,
  executeWithApiKeyRotation,
  isProviderAuthError,
  requireApiKey,
  resolveApiKeyForProvider,
} from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  postJsonResponse,
  providerOperationRetryConfig,
  resolveProviderHttpRequestConfig,
} from "openclaw/plugin-sdk/provider-http";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { classifyOpenAIBaseUrl, OPENAI_API_BASE_URL } from "./base-url.js";
import { OPENAI_DEFAULT_AUDIO_TRANSCRIPTION_MODEL } from "./default-models.js";

const RESPONSES_AUDIO_MODEL = "gpt-6.3-astra";

function resolveAudioModel(model?: string) {
  const id = model?.trim() || OPENAI_DEFAULT_AUDIO_TRANSCRIPTION_MODEL;
  return id.replace(/^(?:openai\/)+/iu, "") === RESPONSES_AUDIO_MODEL ? RESPONSES_AUDIO_MODEL : id;
}

function unsupportedAudioEndpoint(endpoint: ReturnType<typeof classifyOpenAIBaseUrl>) {
  return endpoint !== "unresolved" && endpoint !== "platform"
    ? new Error("Astra audio requires the OpenAI Platform endpoint.")
    : undefined;
}

const audioTypes = new Map([
  [".wav", "audio/wav"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".ogg", "audio/ogg"],
  [".webm", "audio/webm"],
]);

async function transcribeWithResponses(params: AudioTranscriptionRequest, model: string) {
  const apiKey = params.auth?.kind === "api-key" ? params.auth.apiKey : params.apiKey;
  if (params.auth?.kind === "none" || !apiKey.trim()) {
    throw new Error("Select an OpenAI API-key profile to transcribe audio with Astra.");
  }
  const mime = normalizeMimeType(params.mime);
  const extension =
    !mime || mime === "application/octet-stream"
      ? getFileExtension(params.fileName)
      : mime.startsWith("audio/") && extensionForMime(mime);
  const type = extension && audioTypes.get(extension);
  if (!type) {
    throw new Error("Unsupported Astra audio format. Use WAV, MP3, M4A, OGG, or audio WebM.");
  }
  const prefix = `data:${type};base64,`;
  if (prefix.length + 4 * Math.ceil(params.buffer.length / 3) > 50 * 1024 * 1024) {
    throw new Error("Astra inline audio exceeds 50 MiB. Send a shorter recording.");
  }
  const { baseUrl, headers, allowPrivateNetwork, dispatcherPolicy } =
    resolveProviderHttpRequestConfig({
      defaultBaseUrl: OPENAI_API_BASE_URL,
      headers: params.headers,
      request: params.request,
      defaultHeaders: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      provider: "openai",
      api: "openai-responses",
      capability: "audio",
      transport: "media-understanding",
    });
  const language = params.language?.trim();
  const text = [
    "Transcribe the recording verbatim. Return only the transcript, or an empty string if there is no speech.",
    language && language !== "auto" && `Language: ${language}`,
    params.prompt?.trim() && `Spelling and context: ${params.prompt.trim()}`,
  ]
    .filter(Boolean)
    .join("\n");
  const payload = await postJsonResponse({
    url: `${baseUrl}/responses`,
    headers,
    allowPrivateNetwork,
    dispatcherPolicy,
    timeoutMs: params.timeoutMs,
    signal: params.signal,
    fetchFn: params.fetchFn ?? fetch,
    body: {
      model,
      store: false,
      input: [
        {
          role: "user",
          content: [
            { type: "input_audio", audio_url: prefix + params.buffer.toString("base64") },
            { type: "input_text", text },
          ],
        },
      ],
    },
    objectResponse: true,
    errorLabel: "Audio transcription failed",
    errorOptions: { requestHeaders: headers },
    readOptions: { requestHeaders: headers },
  });
  const incomplete =
    "Astra did not return a complete transcript. Try a shorter recording or select openai/gpt-transcribe.";
  if (payload.status !== "completed" || !Array.isArray(payload.output)) {
    throw new Error(incomplete);
  }
  const parts: string[] = [];
  for (const item of payload.output) {
    if (!isRecord(item) || item.type !== "message") {
      continue;
    }
    if (item.status !== "completed" || !Array.isArray(item.content)) {
      throw new Error(incomplete);
    }
    for (const part of item.content) {
      if (!isRecord(part) || part.type !== "output_text" || typeof part.text !== "string") {
        throw new Error(incomplete);
      }
      parts.push(part.text);
    }
  }
  if (!parts.length) {
    throw new Error(incomplete);
  }
  return { model, text: parts.join("").trim() };
}

export async function transcribeOpenAiAudio(params: AudioTranscriptionRequest) {
  const model = resolveAudioModel(params.model);
  if (model === RESPONSES_AUDIO_MODEL) {
    const error = unsupportedAudioEndpoint(classifyOpenAIBaseUrl(params.baseUrl));
    if (error) {
      throw error;
    }
    return transcribeWithResponses(params, model);
  }
  return await transcribeOpenAiCompatibleAudio({
    ...params,
    language: params.language?.trim() === "auto" ? undefined : params.language,
    provider: "openai",
    defaultBaseUrl: OPENAI_API_BASE_URL,
    defaultModel: OPENAI_DEFAULT_AUDIO_TRANSCRIPTION_MODEL,
    // gpt-transcribe replaces the single `language` hint with a `languages` list.
    languageField: /^gpt-transcribe(?:-|$)/.test(model) ? "languages[]" : "language",
    // Proxies such as LiteLLM can default to verbose_json, which gpt-transcribe rejects.
    responseFormat: /(?:^|\/)gpt-transcribe(?:-[^/]*)?$/.test(model) ? "json" : undefined,
  });
}

async function resolveOpenAiAudioAuth(context: AudioTranscriptionConfigContext) {
  const providerConfig = findNormalizedProviderValue(context.cfg.models?.providers, "openai");
  const hasConfiguredKey = hasConfiguredSecretInput(
    providerConfig?.apiKey,
    context.cfg.secrets?.defaults,
  );
  const endpointKind = classifyOpenAIBaseUrl(context.baseUrl);
  const nativeEndpoint =
    endpointKind === "unresolved" || endpointKind === "platform" || endpointKind === "chatgpt";
  const modelId = resolveAudioModel(context.model);
  const responses = modelId === RESPONSES_AUDIO_MODEL;
  const endpointError = responses && unsupportedAudioEndpoint(endpointKind);
  if (endpointError) {
    return { ok: false as const, error: endpointError };
  }
  // Audio's authored provider key owns billing before ambient profiles. This request-local
  // projection preserves that order without changing the agent's text-inference configuration.
  const cfg =
    !context.profile &&
    providerConfig &&
    hasConfiguredKey &&
    (!providerConfig.auth || providerConfig.auth === "api-key")
      ? {
          ...context.cfg,
          models: {
            ...context.cfg.models,
            providers: {
              ...context.cfg.models?.providers,
              openai: { ...providerConfig, auth: "api-key" as const },
            },
          },
        }
      : context.cfg;
  const params = {
    provider: "openai",
    capability: "audio-transcription",
    modelId,
    cfg,
    agentDir: context.agentDir,
    workspaceDir: context.workspaceDir,
    profileId: context.profile,
    preferredProfile: context.preferredProfile,
    lockedProfile: Boolean(context.profile),
  };
  const explicitSubscription = providerConfig?.auth === "oauth" || providerConfig?.auth === "token";
  let auth: Awaited<ReturnType<typeof resolveApiKeyForProvider>>;
  let credential: string;
  try {
    auth = await resolveApiKeyForProvider({
      ...params,
      modelApi: responses
        ? "openai-responses"
        : context.profile || explicitSubscription
          ? undefined
          : "openai-audio-transcriptions",
    }).catch((error: unknown) => {
      if (
        responses ||
        context.profile ||
        hasConfiguredKey ||
        !nativeEndpoint ||
        !isProviderAuthError(error, "missing-provider-auth")
      ) {
        throw error;
      }
      // Only absent API-key credentials allow subscription selection. Failed credentials
      // and rejected uploads never switch accounts or credential classes.
      return resolveApiKeyForProvider(params);
    });
    credential = requireApiKey(auth, "openai");
    if (auth.mode !== "api-key") {
      if (responses) {
        throw new Error("Select an OpenAI API-key profile to transcribe audio with Astra.");
      }
      if (auth.mode !== "oauth" && auth.mode !== "token") {
        throw new Error("OpenAI audio transcription requires an API key or OAuth profile.");
      }
      if (!nativeEndpoint || context.headers || context.request) {
        throw new Error(
          "OpenAI OAuth audio transcription requires the official endpoint without custom request overrides. Remove the overrides or select an OpenAI API-key profile.",
        );
      }
    }
  } catch (error) {
    // This result is exclusively a rejection before uploading audio. HTTP failures
    // below must throw so automatic selection cannot send the file to another provider.
    return { ok: false as const, error };
  }
  return { ok: true as const, value: { auth, credential, nativeEndpoint } };
}

export const isOpenAiAudioConfigured: NonNullable<
  MediaUnderstandingProvider["isAudioConfigured"]
> = async (context) => (await resolveOpenAiAudioAuth(context)).ok;

export const transcribeOpenAiAudioWithContext: NonNullable<
  MediaUnderstandingProvider["transcribeAudioWithContext"]
> = async (context) => {
  const prepared = await resolveOpenAiAudioAuth(context);
  if (!prepared.ok) {
    return prepared;
  }
  const { auth, credential, nativeEndpoint } = prepared.value;
  const transcribe = (apiKey: string) =>
    transcribeOpenAiAudio({
      ...context,
      // Official text-inference bases do not select the batch-audio endpoint.
      baseUrl: nativeEndpoint ? OPENAI_API_BASE_URL : context.baseUrl,
      apiKey,
      ...(auth.mode === "api-key" ? { auth: { kind: "api-key" as const, apiKey } } : {}),
    });
  const value =
    auth.mode === "api-key"
      ? await executeWithApiKeyRotation({
          provider: "openai",
          apiKeys: context.profile
            ? [credential]
            : collectProviderApiKeysForExecution({ provider: "openai", primaryApiKey: credential }),
          transientRetry: providerOperationRetryConfig("read"),
          execute: transcribe,
        })
      : await transcribe(credential);
  return { ok: true, value };
};
