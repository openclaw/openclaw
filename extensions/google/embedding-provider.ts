import {
  buildGeminiEmbeddingRequest,
  readGeminiEmbeddingValues,
  readGeminiBatchEmbeddings,
  resolveGeminiOutputDimensionality,
  normalizeGeminiModel,
  sanitizeGeminiEmbedding,
  GEMINI_MAX_INPUT_TOKENS,
} from "openclaw/plugin-sdk/embedding-native-runtime";
import type {
  EmbeddingInput,
  EmbeddingProviderCallOptions,
} from "openclaw/plugin-sdk/embedding-providers";
import {
  debugEmbeddingsLog,
  embeddingProviderOwnsDestination,
  resolveEmbeddingProviderSsrFPolicy,
  resolveEmbeddingEndpointUrl,
  withRemoteHttpResponse,
  type MemoryEmbeddingProvider,
  type MemoryEmbeddingProviderCreateOptions,
  type RemoteEmbeddingClient,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { resolveMemorySecretInputString } from "openclaw/plugin-sdk/memory-core-host-secret";
import {
  collectProviderApiKeysForExecution,
  executeWithApiKeyRotation,
  requireApiKey,
  resolveApiKeyForProvider,
} from "openclaw/plugin-sdk/provider-auth-runtime";
import {
  createProviderHttpError,
  providerOperationRetryConfig,
  readProviderJsonObjectResponse,
  readProviderResponseErrorText,
} from "openclaw/plugin-sdk/provider-http";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseGeminiAuth } from "./gemini-auth.js";
import { resolveGoogleApiClientHeaders } from "./google-api-client-header.js";

export type GeminiEmbeddingClient = Omit<RemoteEmbeddingClient, "fetchImpl"> & {
  modelPath: string;
  apiKeys: string[];
  /** Header-only clients already carry their destination credentials in headers. */
  headerAuthOnly?: boolean;
  outputDimensionality?: number;
};

const DEFAULT_GOOGLE_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const GOOGLE_RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";
const GOOGLE_RETRY_DELAY_RE = /^(\d+)(?:\.(\d{1,9}))?s$/u;
// Mirrors core's own error-body read limit (extractProviderErrorInfo in
// provider-http-errors.ts) so the clone read below stays bounded like core's.
const GOOGLE_RETRY_INFO_BODY_LIMIT_BYTES = 16 * 1024;

/**
 * Parses the delay hint from a `google.rpc.RetryInfo` detail inside a Gemini error
 * body. Callers should prefer a full (bounded) body read over the 500-char
 * `ProviderHttpError.errorBody` preview: real Gemini 429 payloads run ~1KB+ with
 * the RetryInfo detail near the end of `error.details`, so the truncated preview
 * regularly cuts the hint away.
 */
function extractGoogleRetryInfoDelayMs(errorBody: unknown): number | undefined {
  if (typeof errorBody !== "string" || !errorBody) {
    return undefined;
  }
  try {
    const details = asOptionalRecord(asOptionalRecord(JSON.parse(errorBody))?.error)?.details;
    if (!Array.isArray(details)) {
      return undefined;
    }
    let retryAfterMs: number | undefined;
    for (const rawDetail of details) {
      const detail = asOptionalRecord(rawDetail);
      const retryDelay = normalizeOptionalString(detail?.retryDelay);
      const match = retryDelay ? GOOGLE_RETRY_DELAY_RE.exec(retryDelay) : undefined;
      if (normalizeOptionalString(detail?.["@type"]) !== GOOGLE_RETRY_INFO_TYPE || !match) {
        continue;
      }
      const delayMs =
        Number(match[1]) * 1000 + (match[2] ? Math.ceil(Number(`0.${match[2]}`) * 1000) : 0);
      if (Number.isSafeInteger(delayMs) && delayMs >= 0) {
        retryAfterMs = Math.max(retryAfterMs ?? delayMs, delayMs);
      }
    }
    return retryAfterMs;
  } catch {
    return undefined;
  }
}

export function buildGeminiEmbeddingHeaders(client: GeminiEmbeddingClient, credential: string) {
  const headers = new Headers(
    client.headerAuthOnly
      ? { "Content-Type": "application/json" }
      : parseGeminiAuth(credential).headers,
  );
  for (const [name, value] of Object.entries(client.headers)) {
    headers.set(name, value);
  }
  return Object.fromEntries(headers);
}

async function fetchGeminiEmbeddingPayload(params: {
  client: GeminiEmbeddingClient;
  endpoint: string;
  body: unknown;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  return await executeWithApiKeyRotation({
    provider: "google",
    apiKeys: params.client.apiKeys,
    transientRetry: providerOperationRetryConfig("read"),
    execute: async (credential) => {
      const headers = buildGeminiEmbeddingHeaders(params.client, credential);
      return await withRemoteHttpResponse({
        url: params.endpoint,
        ssrfPolicy: params.client.ssrfPolicy,
        signal: params.signal,
        init: {
          method: "POST",
          headers,
          body: JSON.stringify(params.body),
        },
        onResponse: async (res) => {
          if (!res.ok) {
            // Clone before createProviderHttpError consumes the body: core truncates
            // ProviderHttpError.errorBody to 500 chars, which regularly cuts off the
            // RetryInfo detail near the end of real (~1KB+) Gemini 429 bodies.
            let errorBodyClone: Response | undefined;
            try {
              errorBodyClone = res.clone();
            } catch {
              errorBodyClone = undefined;
            }
            try {
              const error = await createProviderHttpError(res, "gemini embeddings failed", {
                requestHeaders: headers,
                signal: params.signal,
              });
              let retryInfoSource: unknown = error.errorBody;
              if (errorBodyClone) {
                try {
                  retryInfoSource = await readProviderResponseErrorText(
                    errorBodyClone,
                    GOOGLE_RETRY_INFO_BODY_LIMIT_BYTES,
                    headers,
                    params.signal,
                  );
                } catch {
                  params.signal?.throwIfAborted();
                  retryInfoSource = error.errorBody;
                }
              }
              params.signal?.throwIfAborted();
              const retryAfterMs = extractGoogleRetryInfoDelayMs(retryInfoSource);
              if (retryAfterMs !== undefined) {
                error.retryAfterMs = Math.max(retryAfterMs, error.retryAfterMs ?? 0);
              }
              throw error;
            } finally {
              // An early exit while reading the original must also release its tee.
              void errorBodyClone?.body?.cancel().catch(() => undefined);
            }
          }
          return await readProviderJsonObjectResponse(res, "gemini embeddings failed");
        },
      });
    },
  });
}

function normalizeGeminiBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return DEFAULT_GOOGLE_API_BASE_URL;
  }
  const url = URL.parse(trimmed);
  if (!url) {
    return trimmed;
  }
  url.hash = "";
  // OpenAI endpoint aliases and trailing slashes belong to the path, not tenant query values.
  const openAiIndex = url.pathname.indexOf("/openai");
  url.pathname = (openAiIndex < 0 ? url.pathname : url.pathname.slice(0, openAiIndex)).replace(
    /\/+$/,
    "",
  );
  if (
    url.origin.toLowerCase() === "https://generativelanguage.googleapis.com" &&
    url.pathname === "/"
  ) {
    url.pathname = "/v1beta";
  }
  return url.search ? url.href : url.href.replace(/\/$/, "");
}

export async function createGeminiEmbeddingProvider(
  options: MemoryEmbeddingProviderCreateOptions,
): Promise<{ provider: MemoryEmbeddingProvider; client: GeminiEmbeddingClient }> {
  const client = await resolveGeminiEmbeddingClient(options);
  const embedUrl = resolveEmbeddingEndpointUrl(client.baseUrl, `${client.modelPath}:embedContent`);
  const batchUrl = resolveEmbeddingEndpointUrl(
    client.baseUrl,
    `${client.modelPath}:batchEmbedContents`,
  );
  const outputDimensionality = client.outputDimensionality;

  const embedQuery = async (
    text: string,
    callOptions?: EmbeddingProviderCallOptions,
  ): Promise<number[]> => {
    if (!text.trim()) {
      return [];
    }
    const payload = await fetchGeminiEmbeddingPayload({
      client,
      endpoint: embedUrl,
      body: buildGeminiEmbeddingRequest({
        input: text,
        model: client.model,
        role: "query",
        queryInstructionApplied: callOptions?.queryInstructionApplied,
        taskType: options.taskType ?? "RETRIEVAL_QUERY",
        outputDimensionality,
      }),
      signal: callOptions?.signal,
    });
    return sanitizeGeminiEmbedding(
      readGeminiEmbeddingValues(payload.embedding),
      outputDimensionality,
    );
  };

  const embedDocuments = async (
    inputs: EmbeddingInput[],
    callOptions?: EmbeddingProviderCallOptions,
  ): Promise<number[][]> => {
    if (inputs.length === 0) {
      return [];
    }
    const payload = await fetchGeminiEmbeddingPayload({
      client,
      endpoint: batchUrl,
      body: {
        requests: inputs.map((input) =>
          buildGeminiEmbeddingRequest({
            input,
            model: client.model,
            role: "document",
            documentFormatApplied: callOptions?.documentFormatApplied,
            modelPath: client.modelPath,
            taskType: options.taskType ?? "RETRIEVAL_DOCUMENT",
            outputDimensionality,
          }),
        ),
      },
      signal: callOptions?.signal,
    });
    const embeddings = readGeminiBatchEmbeddings(payload, inputs.length);
    return embeddings.map((values) => sanitizeGeminiEmbedding(values, outputDimensionality));
  };

  return {
    provider: {
      id: "gemini",
      model: client.model,
      maxInputTokens: GEMINI_MAX_INPUT_TOKENS[client.model],
      embed: async (input, callOptions) => {
        if (callOptions?.inputType === "query") {
          return await embedQuery(typeof input === "string" ? input : input.text, callOptions);
        }
        return (await embedDocuments([input], callOptions))[0] ?? [];
      },
      embedBatch: async (inputs, callOptions) =>
        callOptions?.inputType === "query"
          ? await Promise.all(
              inputs.map((input) =>
                embedQuery(typeof input === "string" ? input : input.text, callOptions),
              ),
            )
          : await embedDocuments(inputs, callOptions),
    },
    client,
  };
}

async function resolveGeminiEmbeddingClient(
  options: MemoryEmbeddingProviderCreateOptions,
): Promise<GeminiEmbeddingClient> {
  const remote = options.remote;
  const remoteBaseUrl = remote?.baseUrl?.trim();
  const providerConfig = options.config.models?.providers?.google;
  const providerBaseUrl = normalizeGeminiBaseUrl(
    normalizeOptionalString(providerConfig?.baseUrl) || DEFAULT_GOOGLE_API_BASE_URL,
  );
  const rawBaseUrl = remoteBaseUrl || providerBaseUrl;
  const baseUrl = normalizeGeminiBaseUrl(rawBaseUrl);
  const providerOwnsDestination = embeddingProviderOwnsDestination({
    baseUrl,
    providerBaseUrl,
  });
  const ssrfPolicy = resolveEmbeddingProviderSsrFPolicy({
    provider: "google",
    api: providerConfig?.api ?? "google-generative-ai",
    baseUrl,
    allowPrivateNetwork: providerConfig?.request?.allowPrivateNetwork,
  });
  const headerInputs = new Map<string, { name: string; path: string; value: unknown }>();
  for (const [path, source] of [
    [
      "models.providers.google.headers",
      providerOwnsDestination ? providerConfig?.headers : undefined,
    ],
    ["memory.search.remote.headers", remote?.headers],
  ] as const) {
    for (const [name, value] of Object.entries(source ?? {})) {
      const lower = name.toLowerCase();
      const key = lower === "authorization" || lower === "x-goog-api-key" ? lower : name;
      headerInputs.set(key, { name, path: `${path}.${name}`, value: value ?? null });
    }
  }
  const headerOverrides: Record<string, string> = {};
  let headerCredential: string | undefined;
  for (const [key, input] of headerInputs) {
    const value = resolveMemorySecretInputString(input) ?? "";
    headerOverrides[input.name] = value;
    if (value && (key === "authorization" || key === "x-goog-api-key")) {
      headerCredential = value;
    }
  }
  const headers: Record<string, string> = {
    ...headerOverrides,
    ...resolveGoogleApiClientHeaders({
      baseUrl,
      api: "google-generative-ai",
      capability: "other",
      transport: "http",
    }),
  };
  const remoteApiKey = resolveMemorySecretInputString({
    value: remote?.apiKey,
    path: "memory.search.remote.apiKey",
  });
  const pinnedCredential = remoteApiKey || headerCredential;
  let apiKeys: string[];
  if (pinnedCredential) {
    apiKeys = [pinnedCredential];
  } else if (providerOwnsDestination) {
    const auth = await resolveApiKeyForProvider({
      provider: "google",
      cfg: options.config,
      agentDir: options.agentDir,
    });
    apiKeys = collectProviderApiKeysForExecution({
      provider: "google",
      primaryApiKey: requireApiKey(auth, "google"),
    });
  } else {
    throw new Error(
      `Google embedding credentials are not configured for ${baseUrl}. Set memory.search.remote.apiKey, x-goog-api-key, or Authorization for this destination.`,
    );
  }
  const model = normalizeGeminiModel(options.model);
  const modelPath = model.startsWith("models/") ? model : `models/${model}`;
  const outputDimensionality = resolveGeminiOutputDimensionality(model, options.dimensions);
  debugEmbeddingsLog("memory embeddings: gemini client", {
    rawBaseUrl,
    baseUrl,
    model,
    modelPath,
    outputDimensionality,
    embedEndpoint: resolveEmbeddingEndpointUrl(baseUrl, `${modelPath}:embedContent`),
    batchEndpoint: resolveEmbeddingEndpointUrl(baseUrl, `${modelPath}:batchEmbedContents`),
  });
  return {
    baseUrl,
    headers,
    ssrfPolicy,
    model,
    modelPath,
    apiKeys,
    headerAuthOnly: !remoteApiKey && Boolean(headerCredential),
    outputDimensionality,
  };
}
