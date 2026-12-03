import { createHash } from "node:crypto";
import type { CodexInferenceProxy } from "./inference-proxy.js";
import { isJsonObject, type JsonObject } from "./protocol.js";

export type ProviderKind = "openai" | "azure" | "other";

type InferenceRouteIdentity = Pick<CodexInferenceProxy, "baseUrl" | "configurationIdentity">;
export type CodexThreadFingerprintInference = {
  inferenceRoute?: InferenceRouteIdentity;
  inferenceProviderRoutes?: ReadonlyMap<string, InferenceRouteIdentity>;
};

/** Hash owned route configuration, not the process-local relay address and capability token. */
export function resolveCodexThreadFingerprintConfig(
  config: JsonObject,
  inference?: CodexThreadFingerprintInference,
): JsonObject {
  if (!inference) {
    return config;
  }
  let normalized = config;
  for (const provider of configuredProviders(config)) {
    const route = inference.inferenceProviderRoutes?.get(provider) ?? inference.inferenceRoute;
    if (route && isRouteBaseUrl(readProviderBaseUrl(config, provider), route.baseUrl)) {
      normalized = withProviderBaseUrl(normalized, provider, route.configurationIdentity);
    }
  }
  return normalized;
}

const CACHE_ROUTE = /^\/c-([0-9a-f]{32})(?=\/|$)/;
const CACHE_SEGMENT = /^\/c-[0-9a-f]{32}$/;

/** End of the relay handle's first path segment, its capability token. */
function afterToken(url: string, pathStart: number): number {
  const end = pathStart < 0 ? -1 : url.indexOf("/", pathStart + 1);
  return end < 0 ? url.length : end;
}

function handleTokenEnd(baseUrl: string): number {
  return afterToken(baseUrl, baseUrl.indexOf("/", baseUrl.indexOf("//") + 2));
}

/**
 * A run's own prompt-cache key rides in its thread's relay URL as a one-way digest: the URL is the
 * only route value Codex presents on every connection, including startup prewarm. The segment sits
 * right after the capability token, so the native path markers Codex reads from the URL (the
 * Azure marker and the `/backend-api/codex` suffix) stay exactly where they were.
 */
export function withCacheRoute(baseUrl: string, cacheKey: string | undefined): string {
  if (!cacheKey) {
    return baseUrl;
  }
  const at = handleTokenEnd(baseUrl);
  const digest = createHash("sha256").update(cacheKey).digest("hex").slice(0, 32);
  return baseUrl.slice(0, at) + "/c-" + digest + baseUrl.slice(at);
}

/** The exact private relay handle, optionally with one cache-route segment; never another URL. */
export function isRouteBaseUrl(value: unknown, baseUrl: string): boolean {
  if (typeof value !== "string") {
    return false;
  }
  if (value === baseUrl) {
    return true;
  }
  const at = handleTokenEnd(baseUrl);
  const tail = baseUrl.slice(at);
  return (
    value.length === baseUrl.length + 35 &&
    value.startsWith(baseUrl.slice(0, at)) &&
    value.endsWith(tail) &&
    CACHE_SEGMENT.test(value.slice(at, value.length - tail.length))
  );
}

/**
 * Authenticates a relay request path against the private route prefix, with or without one cache
 * route after the token. Returns the native request path and the cache route, or nothing.
 */
export function splitCacheRoute(
  url: string,
  pathPrefix: string,
): { suffix: string; cacheRoute?: string } | undefined {
  const at = afterToken(pathPrefix, 0);
  const match = url.startsWith(pathPrefix.slice(0, at)) ? CACHE_ROUTE.exec(url.slice(at)) : null;
  const path = match ? pathPrefix.slice(0, at) + url.slice(at + match[0].length) : undefined;
  if (match && path?.startsWith(pathPrefix + "/")) {
    return { suffix: path.slice(pathPrefix.length), cacheRoute: match[1] };
  }
  // An upstream path may itself start with a cache-shaped segment; unkeyed requests keep it.
  return url.startsWith(pathPrefix + "/") ? { suffix: url.slice(pathPrefix.length) } : undefined;
}

export function providerKind(name: unknown): ProviderKind | undefined {
  if (name === "Amazon Bedrock" || name === "Amazon Bedrock Runtime") {
    return undefined;
  }
  return name === "OpenAI"
    ? "openai"
    : typeof name === "string" && name.toLowerCase() === "azure"
      ? "azure"
      : "other";
}

export function hasProviderAws(config: JsonObject | undefined, provider: string): boolean {
  return (
    readProviderField(config, provider, "aws") != null ||
    Object.keys(config ?? {}).some((key) => key.startsWith(`model_providers.${provider}.aws.`))
  );
}

export function configuredProviders(...configs: (JsonObject | undefined)[]): Set<string> {
  const providers = new Set(["openai"]);
  for (const config of configs) {
    for (const provider of Object.keys(
      isJsonObject(config?.model_providers) ? config.model_providers : {},
    )) {
      providers.add(provider);
    }
    for (const key of Object.keys(config ?? {})) {
      const provider = /^model_providers\.([^.]+)(?:\.|$)/.exec(key)?.[1];
      if (provider) {
        providers.add(provider);
      }
    }
  }
  return providers;
}

export function projectProviderRoutes(
  config: JsonObject | undefined,
  providers: ReadonlyMap<string, CodexInferenceProxy>,
): JsonObject {
  let projected = config ?? {};
  for (const [provider, route] of providers) {
    projected = withProviderBaseUrl(projected, provider, route.baseUrl);
  }
  return projected;
}

export function readProviderBaseUrl(config: JsonObject | undefined, provider: string): unknown {
  return provider === "openai"
    ? config?.openai_base_url
    : readProviderField(config, provider, "base_url");
}

export function readProviderField(
  config: JsonObject | undefined,
  provider: string,
  field: string,
): unknown {
  const providers = isJsonObject(config?.model_providers) ? config.model_providers : undefined;
  const selected = providers?.[provider];
  const flat = config?.[`model_providers.${provider}`];
  return (
    config?.[`model_providers.${provider}.${field}`] ??
    (isJsonObject(flat) ? flat[field] : undefined) ??
    (isJsonObject(selected) ? selected[field] : undefined)
  );
}

export function withProviderBaseUrl(
  config: JsonObject | undefined,
  provider: string,
  baseUrl: string,
): JsonObject {
  if (provider === "openai") {
    return { ...config, openai_base_url: baseUrl };
  }
  const providers = isJsonObject(config?.model_providers) ? config.model_providers : {};
  const selected = providers[provider];
  const providerKey = `model_providers.${provider}`;
  const baseUrlKey = `${providerKey}.base_url`;
  const flat = config?.[providerKey];
  // A sparse native table overlay changes only this URL; native still owns auth and headers.
  return {
    ...config,
    model_providers: {
      ...providers,
      [provider]: { ...(isJsonObject(selected) ? selected : {}), base_url: baseUrl },
    },
    ...(isJsonObject(flat) ? { [providerKey]: { ...flat, base_url: baseUrl } } : {}),
    ...(config?.[baseUrlKey] !== undefined ? { [baseUrlKey]: baseUrl } : {}),
  };
}
