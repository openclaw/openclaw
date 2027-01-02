import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { EmbeddingProviderCreateOptions } from "../../../../src/plugins/embedding-provider-types.js";
import { resolveAzureApiVersionRequestTarget } from "./azure-api-version-request.js";
import {
  embeddingProviderOwnsDestination,
  normalizeEmbeddingDestinationKey,
  resolveEmbeddingEndpointUrl,
} from "./embedding-destination.js";
import { requireApiKey, resolveApiKeyForProvider } from "./openclaw-runtime-auth.js";
import {
  resolveProviderRequestPolicyConfig,
  resolveProviderTransportSsrFPolicy,
  type SsrFPolicy,
} from "./openclaw-runtime-network.js";
import type { RemoteEmbeddingRequestAuth } from "./remote-http.js";
import { resolveMemorySecretInputString } from "./secret-input.js";

export {
  embeddingProviderOwnsDestination,
  resolveEmbeddingEndpointUrl,
} from "./embedding-destination.js";

export type RemoteEmbeddingProviderId = string;

function resolveOpenClawAttributionHeaders(): Record<string, string> {
  const version = typeof process !== "undefined" ? process.env.OPENCLAW_VERSION?.trim() : undefined;
  return {
    originator: "openclaw",
    ...(version ? { version } : {}),
    "User-Agent": version ? `openclaw/${version}` : "openclaw",
  };
}

function resolveEmbeddingHeaders(
  ...sources: Array<{ headers: Record<string, unknown> | undefined; path: string }>
): Map<string, [string, string]> {
  const resolved = new Map<string, [string, string]>();
  for (const source of sources) {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(source.headers ?? {})) {
      const header = resolveMemorySecretInputString({ value, path: `${source.path}.${name}` });
      if (header) {
        headers[name] = header;
      }
    }
    for (const entry of Object.entries(headers)) {
      resolved.set(entry[0].toLowerCase(), entry);
    }
  }
  return resolved;
}

function isNativeOpenAIEmbeddingRoute(provider: string, baseUrl: string): boolean {
  return (
    provider === "openai" &&
    URL.parse(baseUrl)?.hostname.toLowerCase().replace(/\.+$/, "") === "api.openai.com"
  );
}

const NATIVE_CHAT_ONLY_SUBSCRIPTION_BASE_URL = "https://chatgpt.com/backend-api/codex";

function isNativeChatOnlySubscriptionRoute(
  api: string | undefined,
  baseUrl: string | undefined,
): boolean {
  return (
    api === "openai-chatgpt-responses" &&
    normalizeEmbeddingDestinationKey(NATIVE_CHAT_ONLY_SUBSCRIPTION_BASE_URL) ===
      normalizeEmbeddingDestinationKey(baseUrl ?? "")
  );
}

type RemoteEmbeddingProviderConfigProjection = {
  api?: string;
  baseUrl?: string;
  headers?: Record<string, unknown>;
};

type RemoteEmbeddingRemoteProjection = {
  baseUrl?: string;
  headers?: Record<string, unknown>;
};

function resolveRemoteEmbeddingProjection(params: {
  provider: RemoteEmbeddingProviderId;
  providerConfig: RemoteEmbeddingProviderConfigProjection | undefined;
  remote: RemoteEmbeddingRemoteProjection | undefined;
  defaultBaseUrl: string;
}): {
  baseUrl: string;
  providerOwnsDestination: boolean;
  headerOverrides: Map<string, [string, string]>;
} {
  const remoteBaseUrl = normalizeOptionalString(params.remote?.baseUrl);
  const providerBaseUrl = isNativeChatOnlySubscriptionRoute(
    normalizeOptionalString(params.providerConfig?.api),
    normalizeOptionalString(params.providerConfig?.baseUrl),
  )
    ? params.defaultBaseUrl
    : normalizeOptionalString(params.providerConfig?.baseUrl) || params.defaultBaseUrl;
  const baseUrl = remoteBaseUrl || providerBaseUrl;
  const providerOwnsDestination = embeddingProviderOwnsDestination({
    baseUrl,
    providerBaseUrl,
  });
  const headerOverrides = resolveEmbeddingHeaders(
    {
      headers: providerOwnsDestination ? params.providerConfig?.headers : undefined,
      path: `models.providers.${params.provider}.headers`,
    },
    {
      headers: params.remote?.headers,
      path: "memory.search.remote.headers",
    },
  );
  return { baseUrl, providerOwnsDestination, headerOverrides };
}

export function resolveRemoteEmbeddingRequestDestination(params: {
  provider: RemoteEmbeddingProviderId;
  providerConfig: RemoteEmbeddingProviderConfigProjection | undefined;
  remote: RemoteEmbeddingRemoteProjection | undefined;
  defaultBaseUrl: string;
}): string | undefined {
  const projection = resolveRemoteEmbeddingProjection(params);
  let endpointUrl: string;
  try {
    endpointUrl = resolveEmbeddingEndpointUrl(projection.baseUrl, "embeddings");
  } catch {
    return undefined;
  }
  const target = resolveAzureApiVersionRequestTarget({
    url: endpointUrl,
    headers: Object.fromEntries(projection.headerOverrides.values()),
  });
  return normalizeEmbeddingDestinationKey(target.url);
}

export async function resolveRemoteEmbeddingBearerClient(params: {
  provider: RemoteEmbeddingProviderId;
  capability?: string;
  options: EmbeddingProviderCreateOptions;
  defaultBaseUrl: string;
}): Promise<{
  baseUrl: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  resolveRequestHeaders?: RemoteEmbeddingRequestAuth;
}> {
  const remote = params.options.remote;
  const remoteApiKey = resolveMemorySecretInputString({
    value: remote?.apiKey,
    path: "memory.search.remote.apiKey",
  });
  const providerConfig = params.options.config.models?.providers?.[params.provider];
  const { baseUrl, providerOwnsDestination, headerOverrides } = resolveRemoteEmbeddingProjection({
    provider: params.provider,
    providerConfig,
    remote,
    defaultBaseUrl: params.defaultBaseUrl,
  });
  const hasExplicitAuthorization = headerOverrides.has("authorization");
  const resolveAuth = (forceRefresh: boolean, signal?: AbortSignal) =>
    resolveApiKeyForProvider({
      provider: params.provider,
      capability: params.capability,
      modelBaseUrl: baseUrl,
      cfg: params.options.config,
      agentDir: params.options.agentDir,
      forceRefresh,
      signal,
    });
  const auth =
    !hasExplicitAuthorization && !remoteApiKey && providerOwnsDestination
      ? await resolveAuth(false)
      : undefined;
  const apiKey = hasExplicitAuthorization
    ? undefined
    : remoteApiKey || (auth ? requireApiKey(auth, params.provider) : undefined);
  if (!apiKey && !hasExplicitAuthorization) {
    throw new Error(
      `${params.provider} embedding credentials are not configured for ${baseUrl}. Set memory.search.remote.apiKey or an Authorization header for this destination.`,
    );
  }
  const entries: Array<[string, string]> = [["Content-Type", "application/json"]];
  if (apiKey && auth?.mode !== "oauth") {
    entries.push(["Authorization", `Bearer ${apiKey}`]);
  }
  entries.push(...headerOverrides.values());
  if (isNativeOpenAIEmbeddingRoute(params.provider, baseUrl)) {
    entries.push(...Object.entries(resolveOpenClawAttributionHeaders()));
  }
  const headers = Object.fromEntries(
    new Map(entries.map((entry) => [entry[0].toLowerCase(), entry])).values(),
  );
  const resolveRequestHeaders: RemoteEmbeddingRequestAuth | undefined =
    auth?.mode === "oauth"
      ? async ({ forceRefresh, signal }) => ({
          Authorization: `Bearer ${requireApiKey(await resolveAuth(forceRefresh, signal), params.provider)}`,
        })
      : undefined;
  return {
    baseUrl,
    headers,
    ...(resolveRequestHeaders ? { resolveRequestHeaders } : {}),
    ssrfPolicy: resolveEmbeddingProviderSsrFPolicy({
      provider: params.provider,
      api: providerConfig?.api ?? "openai-completions",
      baseUrl,
      allowPrivateNetwork: providerConfig?.request?.allowPrivateNetwork,
    }),
  };
}

export function resolveEmbeddingProviderSsrFPolicy(params: {
  provider: string;
  api?: string;
  baseUrl: string;
  allowPrivateNetwork?: boolean;
}): SsrFPolicy | undefined {
  const policy = resolveProviderRequestPolicyConfig({
    provider: params.provider,
    api: params.api,
    baseUrl: params.baseUrl,
    capability: "other",
    request: { allowPrivateNetwork: params.allowPrivateNetwork },
  });
  return resolveProviderTransportSsrFPolicy({
    baseUrl: params.baseUrl,
    url: params.baseUrl,
    allowPrivateNetwork: policy.allowPrivateNetwork,
    trustConfiguredBaseUrlOrigin: policy.trustConfiguredBaseUrlOrigin,
  });
}
