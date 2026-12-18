import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-types";
import { LMSTUDIO_DEFAULT_BASE_URL } from "./defaults.js";

function normalizeUrlPath(pathname: string): string {
  return pathname
    .replace(/\/+$/, "")
    .replace(/\/api\/v1$/i, "")
    .replace(/\/v1$/i, "");
}

export function toFetchableLmstudioBaseUrl(value: string): string {
  if (
    /^https?:\/\//i.test(value) ||
    !(
      /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9.-]+\.[a-z]{2,}|[^/\s?#]+:\d+)(?:[/?#].*)?$/i.test(
        value,
      ) && !value.startsWith("/")
    )
  ) {
    return value;
  }
  return `http://${value}`;
}

export function resolveLmstudioServerBase(configuredBaseUrl?: string): string {
  const configured = configuredBaseUrl?.trim();
  const resolved = configured || LMSTUDIO_DEFAULT_BASE_URL;
  const fetchableBaseUrl = toFetchableLmstudioBaseUrl(resolved);
  const parsed = URL.parse(fetchableBaseUrl);
  if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    const pathname = normalizeUrlPath(parsed.pathname);
    parsed.pathname = pathname.length > 0 ? pathname : "/";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/, "");
  }
  const normalized = normalizeUrlPath(resolved.replace(/\/+$/, ""));
  return normalized.length > 0 ? normalized : LMSTUDIO_DEFAULT_BASE_URL;
}

export function resolveLmstudioInferenceBase(configuredBaseUrl?: string): string {
  const serverBase = resolveLmstudioServerBase(configuredBaseUrl);
  return `${serverBase}/v1`;
}

export function normalizeLmstudioProviderConfig(
  provider: ModelProviderConfig,
): ModelProviderConfig {
  const configuredBaseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "";
  if (!configuredBaseUrl) {
    return provider;
  }
  const normalizedBaseUrl = resolveLmstudioInferenceBase(configuredBaseUrl);
  const request =
    provider.request && typeof provider.request === "object" && !Array.isArray(provider.request)
      ? provider.request
      : undefined;
  const requestWithPrivateNetworkDefault =
    typeof request?.allowPrivateNetwork === "boolean"
      ? request
      : {
          ...request,
          allowPrivateNetwork: true,
        };
  if (
    normalizedBaseUrl === provider.baseUrl &&
    requestWithPrivateNetworkDefault === provider.request
  ) {
    return provider;
  }
  return {
    ...provider,
    baseUrl: normalizedBaseUrl,
    request: requestWithPrivateNetworkDefault,
  };
}
