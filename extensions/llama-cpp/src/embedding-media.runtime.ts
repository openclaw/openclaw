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
  resolveEmbeddingEndpointUrl,
  resolveEmbeddingProviderSsrFPolicy,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { LLAMA_CPP_EMBEDDING_MEDIA_ID, LLAMA_CPP_PROVIDER_ID } from "./defaults.js";
import { audioFormats, embeddingMediaMimeTypes } from "./embedding-media.js";
import { isManagedLlamaCppMediaProvider } from "./media-config.js";

export function hasInlineMedia(input: EmbeddingInput) {
  return typeof input !== "string" && hasNonTextEmbeddingParts(input);
}

function readMediaVectors(payload: unknown, count: number): number[][] {
  const invalid = () =>
    Object.assign(new Error("Malformed llama.cpp media embedding response."), {
      code: "INVALID_EMBEDDING_RESPONSE",
    });
  const data = isRecord(payload) ? payload.data : undefined;
  if (!Array.isArray(data) || data.length !== count) {
    throw invalid();
  }
  const indexed = data[0]?.index !== undefined;
  const vectors: number[][] = [];
  for (const [position, row] of data.entries()) {
    const index = indexed ? row?.index : position;
    const vector = row?.embedding;
    if (
      (row?.index !== undefined) !== indexed ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= count ||
      vectors[index] !== undefined ||
      !Array.isArray(vector) ||
      vector.length === 0 ||
      !vector.every(Number.isFinite)
    ) {
      throw invalid();
    }
    vectors[index] = vector;
  }
  return vectors;
}

export function embeddingMedia(
  modalities: readonly EmbeddingMediaModality[],
  provider: ModelProviderConfig,
  { inputType, queryInputType, documentInputType }: EmbeddingProviderCreateOptions,
) {
  const baseUrl = provider.baseUrl;
  const url = resolveEmbeddingEndpointUrl(baseUrl, "embeddings");
  const assertDirectLoopback = () => {
    if (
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
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  for (const [name, value] of Object.entries(provider.headers ?? {})) {
    const resolved = normalizeResolvedSecretInputString({
      value,
      path: `models.providers.llama-cpp.headers.${name}`,
    });
    if (resolved) {
      headers[name.trim().toLowerCase()] = resolved;
    }
  }
  if (!headers.authorization) {
    const key = normalizeResolvedSecretInputString({
      value: provider.apiKey,
      path: "models.providers.llama-cpp.apiKey",
    });
    if (key) {
      headers.authorization = `Bearer ${key}`;
    }
  }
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
    const deadline = options?.[EMBEDDING_DEADLINE_CONTROL];
    const lease = await acquire?.(
      {
        providerId: LLAMA_CPP_PROVIDER_ID,
        baseUrl,
        headers,
        onReadinessWait: (waiting) => deadline?.report(waiting ? "pause" : "resume"),
      },
      signal,
    );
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
        if (!response.ok) {
          throw new Error(`llama.cpp media embeddings failed: HTTP ${response.status}`);
        }
        const payload = await readProviderJsonResponse<unknown>(
          response,
          "llama.cpp media embeddings failed",
        );
        const vectors = readMediaVectors(payload, inputs.length);
        options?.onUsage?.(extractEmbeddingUsage(payload));
        return vectors;
      } finally {
        await release();
      }
    } finally {
      lease?.release();
    }
  };
  return { mimeTypes, embedBatch };
}
