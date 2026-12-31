import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAzureApiVersionRequestTarget } from "../../packages/memory-host-sdk/src/host/azure-api-version-request.js";
import {
  embeddingProviderOwnsDestination,
  normalizeEmbeddingBaseUrl,
  normalizeEmbeddingDestinationKey,
  resolveEmbeddingDestinationKey,
  resolveEmbeddingEndpointUrl,
} from "../../packages/memory-host-sdk/src/host/embedding-destination.js";
import { normalizeResolvedSecretInputString } from "../config/types.secrets.js";

type EmbeddingHeaders = Record<string, unknown>;

export function buildOpenAICompatibleEmbeddingHeaders(params: {
  apiKey: string | undefined;
  provider: EmbeddingHeaders | undefined;
  remote: EmbeddingHeaders | undefined;
}): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  for (const [path, extra] of [
    ["models.providers.*.headers", params.provider],
    ["memory.search.remote.headers", params.remote],
  ] as const) {
    for (const [name, rawValue] of Object.entries(extra ?? {})) {
      const normalizedName = name.trim().toLowerCase();
      if (!normalizedName) {
        continue;
      }
      const value = normalizeResolvedSecretInputString({
        value: rawValue,
        path: `${path}.${normalizedName}`,
      });
      if (value) {
        headers[normalizedName] = value;
      }
    }
  }
  if (params.apiKey && !headers.authorization) {
    headers.authorization = `Bearer ${params.apiKey}`;
  }
  return headers;
}

export function resolveOpenAICompatibleEmbeddingHeaders(params: {
  baseUrl: string;
  providerBaseUrl: string | undefined;
  providerHeaders: EmbeddingHeaders | undefined;
  remoteHeaders: EmbeddingHeaders | undefined;
  remoteApiKey: string | undefined;
}): { providerOwnsDestination: boolean; headers: Record<string, string> } {
  const providerBaseUrl = normalizeOptionalString(params.providerBaseUrl);
  const providerOwnsDestination =
    providerBaseUrl !== undefined &&
    embeddingProviderOwnsDestination({ baseUrl: params.baseUrl, providerBaseUrl });
  return {
    providerOwnsDestination,
    headers: buildOpenAICompatibleEmbeddingHeaders({
      apiKey: params.remoteApiKey,
      provider: providerOwnsDestination ? params.providerHeaders : undefined,
      remote: params.remoteHeaders,
    }),
  };
}

export function resolveOpenAICompatibleEmbeddingRequestTarget(params: {
  baseUrl: string;
  headers: Record<string, string>;
}): { url: string; headers: Record<string, string> } {
  const endpointUrl = resolveEmbeddingEndpointUrl(params.baseUrl, "embeddings");
  return resolveAzureApiVersionRequestTarget({ url: endpointUrl, headers: params.headers });
}

export function resolveOpenAICompatibleEmbeddingDestination(params: {
  baseUrl: string | undefined;
  providerBaseUrl: string | undefined;
  providerHeaders: EmbeddingHeaders | undefined;
  remoteHeaders: EmbeddingHeaders | undefined;
}): string | undefined {
  const trimmed = normalizeOptionalString(params.baseUrl);
  if (!trimmed) {
    return undefined;
  }
  const baseUrl = normalizeEmbeddingBaseUrl(trimmed);
  if (resolveEmbeddingDestinationKey(baseUrl) === undefined) {
    return undefined;
  }
  const { headers } = resolveOpenAICompatibleEmbeddingHeaders({
    baseUrl,
    providerBaseUrl: params.providerBaseUrl,
    providerHeaders: params.providerHeaders,
    remoteHeaders: params.remoteHeaders,
    remoteApiKey: undefined,
  });
  return normalizeEmbeddingDestinationKey(
    resolveOpenAICompatibleEmbeddingRequestTarget({ baseUrl, headers }).url,
  );
}
