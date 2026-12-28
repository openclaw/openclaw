import {
  EMBEDDING_DEADLINE_CONTROL,
  type AcquireConfiguredProviderLocalService,
  type EmbeddingInput,
  type EmbeddingMediaModality,
  type EmbeddingProviderCallOptions,
  type EmbeddingProviderCreateOptions,
} from "openclaw/plugin-sdk/embedding-providers";
import {
  extractEmbeddingUsage,
  hasNonTextEmbeddingParts,
  readEmbeddingVectors,
  resolveEmbeddingEndpointUrl,
  resolveEmbeddingProviderSsrFPolicy,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  createProviderHttpError,
  readProviderJsonResponse,
  truncateErrorDetail,
} from "openclaw/plugin-sdk/provider-http";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { sanitizeTerminalText } from "openclaw/plugin-sdk/terminal-safe-text";
import {
  LLAMA_CPP_EMBEDDING_MEDIA_ID,
  LLAMA_CPP_LOCAL_AUTH_MARKER,
  LLAMA_CPP_PROVIDER_ID,
} from "./defaults.js";
import { audioFormats, embeddingMediaMimeTypes } from "./embedding-media.js";
import { isManagedLlamaCppMediaProvider } from "./media-config.js";

export function hasInlineMedia(input: EmbeddingInput) {
  return typeof input !== "string" && hasNonTextEmbeddingParts(input);
}

export function embeddingMedia(
  modalities: readonly EmbeddingMediaModality[],
  provider: ModelProviderConfig,
  {
    config,
    agentDir,
    inputType,
    queryInputType,
    documentInputType,
  }: EmbeddingProviderCreateOptions,
) {
  const baseUrl = provider.baseUrl;
  const url = resolveEmbeddingEndpointUrl(baseUrl, "embeddings");
  const assertDirectLoopback = () => {
    if (
      config.models?.providers?.[LLAMA_CPP_PROVIDER_ID] !== provider ||
      !isManagedLlamaCppMediaProvider(provider) ||
      provider.baseUrl !== baseUrl ||
      new URL(url).origin !== new URL(baseUrl).origin
    ) {
      throw new Error(
        "Local media embeddings require a direct loopback llama.cpp server. Remove any explicit provider proxy and add the server address to NO_PROXY when using an environment proxy.",
      );
    }
  };
  assertDirectLoopback();
  const mimeTypes = embeddingMediaMimeTypes(modalities);
  const serialize = (input: EmbeddingInput) => {
    if (typeof input === "string") {
      return input;
    }
    if (!hasNonTextEmbeddingParts(input)) {
      return input.parts?.length
        ? input.parts.map((part) => (part.type === "text" ? part.text : "")).join("")
        : input.text;
    }
    return {
      content: input.parts?.map((part) => {
        if (part.type === "text") {
          return part;
        }
        if (!mimeTypes.includes(part.mimeType)) {
          throw new Error("Unsupported or disabled llama.cpp embedding media type.");
        }
        const format = audioFormats.get(part.mimeType);
        return format
          ? { type: "input_audio", input_audio: { data: part.data, format } }
          : { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } };
      }),
    };
  };
  const providerHeaders: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  for (const [name, value] of Object.entries(provider.headers ?? {})) {
    const normalizedName = name.trim().toLowerCase();
    if (!normalizedName) {
      continue;
    }
    const resolved = normalizeResolvedSecretInputString({
      value,
      path: `models.providers.llama-cpp.headers.${normalizedName}`,
    });
    if (resolved) {
      providerHeaders[normalizedName] = resolved;
    }
  }
  const configuredKey = providerHeaders.authorization
    ? undefined
    : normalizeResolvedSecretInputString({
        value: provider.apiKey,
        path: "models.providers.llama-cpp.apiKey",
      });
  const resolveHeaders = async (signal?: AbortSignal) => {
    if (
      !configuredKey ||
      (configuredKey === LLAMA_CPP_LOCAL_AUTH_MARKER && providerHeaders["x-api-key"])
    ) {
      return providerHeaders;
    }
    let key = configuredKey;
    if (key !== LLAMA_CPP_LOCAL_AUTH_MARKER) {
      const { resolveApiKeyForProvider, requireApiKey } =
        await import("openclaw/plugin-sdk/provider-auth-runtime");
      const auth = await resolveApiKeyForProvider({
        cfg: config,
        agentDir,
        provider: LLAMA_CPP_PROVIDER_ID,
        modelApi: provider.api,
        modelBaseUrl: baseUrl,
        allowAuthProfileFallback: false,
        skipSetupProviderFallback: true,
        signal,
      });
      if (auth.profileId) {
        key = requireApiKey(auth, LLAMA_CPP_PROVIDER_ID);
      }
    }
    return { ...providerHeaders, authorization: `Bearer ${key}` };
  };
  const policy = resolveEmbeddingProviderSsrFPolicy({
    provider: LLAMA_CPP_PROVIDER_ID,
    api: provider.api ?? "openai-completions",
    baseUrl,
    allowPrivateNetwork: provider.request?.allowPrivateNetwork,
  });
  const embedBatch = async (
    inputs: readonly EmbeddingInput[],
    options: EmbeddingProviderCallOptions | undefined,
    acquire: AcquireConfiguredProviderLocalService | undefined,
  ) => {
    const signal = options?.signal;
    signal?.throwIfAborted();
    assertDirectLoopback();
    const kind = options?.inputType;
    const task =
      kind === "query" ? queryInputType : kind === "document" ? documentInputType : undefined;
    const body = JSON.stringify({
      model: LLAMA_CPP_EMBEDDING_MEDIA_ID,
      input: inputs.map(serialize),
      input_type: task?.trim() || inputType?.trim() || undefined,
    });
    const headers = await resolveHeaders(signal);
    signal?.throwIfAborted();
    assertDirectLoopback();
    const deadline = options?.[EMBEDDING_DEADLINE_CONTROL];
    const target = {
      providerId: LLAMA_CPP_PROVIDER_ID,
      baseUrl,
      pendingRequestUrl: url,
      headers,
      onReadinessWait: (waiting: boolean) => deadline?.report(waiting ? "pause" : "resume"),
    };
    const lease = await acquire?.(target, signal);
    try {
      signal?.throwIfAborted();
      assertDirectLoopback();
      const { response, release } = await fetchWithSsrFGuard({
        url,
        init: { method: "POST", headers, body },
        signal,
        policy,
        maxRedirects: 0,
        auditContext: "embedding-provider:llama-cpp",
      });
      try {
        const label = "llama.cpp media embeddings failed";
        if (!response.ok) {
          const error = await createProviderHttpError(response, label, {
            signal,
            requestHeaders: headers,
            maxBodyBytes: 4096,
            statusPrefix: "HTTP ",
          });
          error.message = truncateErrorDetail(sanitizeTerminalText(error.message), 480);
          if (
            response.status === 500 &&
            /: Failed to load image or audio file(?: \[type=server_error\])?$/u.test(error.message)
          ) {
            error.message += " Replace or remove the unreadable file and retry indexing.";
            throw Object.assign(error, { code: "EMBEDDING_INPUT_UNDECODABLE" });
          }
          if (
            /input \(\d+ tokens\) is too large to process\. increase the physical batch size \(current batch size: \d+\)/iu.test(
              error.message,
            )
          ) {
            // llama.cpp returns HTTP 500 for an input that cannot fit even on a healthy worker.
            if (
              inputs.some(
                (input) =>
                  typeof input !== "string" &&
                  input.parts?.some(
                    (part) => part.type === "inline-data" && audioFormats.has(part.mimeType),
                  ),
              )
            ) {
              error.message += " Shorten or split the audio clip and retry indexing.";
            }
            throw Object.assign(error, { code: "EMBEDDING_INPUT_TOO_LARGE" });
          }
          throw error;
        }
        const payload = await readProviderJsonResponse<unknown>(response, label, {
          requestHeaders: headers,
          signal,
        });
        const vectors = readEmbeddingVectors(
          asOptionalRecord(payload)?.data,
          inputs.length,
          "Malformed llama.cpp media embedding response",
        );
        options?.onUsage?.(extractEmbeddingUsage(payload));
        return vectors;
      } finally {
        await release();
      }
    } finally {
      lease?.release();
    }
  };
  const textAuthorization = async (signal?: AbortSignal) => {
    if (!configuredKey || configuredKey === LLAMA_CPP_LOCAL_AUTH_MARKER) {
      return undefined;
    }
    const { authorization } = await resolveHeaders(signal);
    assertDirectLoopback();
    return authorization ? { headers: { authorization } } : undefined;
  };
  return { mimeTypes, embedBatch, textAuthorization };
}
