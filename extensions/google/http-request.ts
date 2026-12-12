import {
  extractErrorCode,
  formatErrorMessage,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import { responseWithRelease } from "openclaw/plugin-sdk/fetch-runtime";
import {
  redactProviderResponseErrorText,
  resolveProviderHttpRequestConfig,
  resolveProviderHttpRequestConfigWithOriginTrust,
  resolveProviderTransportSsrFPolicy,
  sanitizeConfiguredModelProviderRequest,
  type ProviderRequestTransportOverrides,
} from "openclaw/plugin-sdk/provider-http";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { fetchWithRuntimeDispatcherOrMockedGlobal } from "openclaw/plugin-sdk/runtime-fetch";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseGeminiAuth } from "./gemini-auth.js";
import { resolveGoogleApiClientHeaders } from "./google-api-client-header.js";
import {
  DEFAULT_GOOGLE_API_BASE_URL,
  normalizeGoogleGenerativeAiBaseUrl,
  resolveGoogleGenerativeAiSdkHttpOptions,
} from "./src/google-api-base-url.js";

export function resolveGoogleGenerationHttpConfig(
  provider: ModelProviderConfig | undefined,
  capability: "audio" | "video",
  apiKey: string,
) {
  const options = resolveGoogleGenerativeAiSdkHttpOptions(
    normalizeOptionalString(provider?.baseUrl) ?? process.env.GOOGLE_GEMINI_BASE_URL,
  );
  const request = sanitizeConfiguredModelProviderRequest(provider?.request);
  const useNativeAuth = !request?.auth || request.auth.mode === "provider-default";
  const http = resolveProviderHttpRequestConfigWithOriginTrust({
    baseUrl: options.baseUrl,
    defaultBaseUrl: DEFAULT_GOOGLE_API_BASE_URL,
    provider: "google",
    api: "google-generative-ai",
    capability,
    defaultHeaders: useNativeAuth
      ? parseGeminiAuth(apiKey).headers
      : { "Content-Type": "application/json" },
    providerHeaders: provider?.headers,
    request,
  });
  const origin = new URL(http.baseUrl).origin;
  const fetchGeneration = (url: string, init: RequestInit, timeoutMs?: number) => {
    if (new URL(url).origin !== origin) {
      throw new Error("Google generation request changed origin");
    }
    const headers = new Headers(init.headers);
    // @google/genai adds its own API key before calling the supplied fetch.
    headers.delete("x-goog-api-key");
    http.headers.forEach((value, name) => headers.set(name, value));
    return fetchWithSsrFGuard({
      url,
      init: { ...init, headers, mode: "same-origin" },
      timeoutMs,
      policy: resolveProviderTransportSsrFPolicy({ ...http, url }),
      dispatcherPolicy: http.dispatcherPolicy,
    });
  };
  const sdkFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const { response, release } = await fetchGeneration(url, init ?? {});
    return responseWithRelease(response, release);
  };
  return {
    httpOptions: { ...options, fetch: sdkFetch },
    origin,
    headers: http.headers,
    fetchGeneration,
    fetchDownload(url: string, timeoutMs: number) {
      const policy = resolveProviderTransportSsrFPolicy({
        url,
        baseUrl: http.baseUrl,
        trustConfiguredBaseUrlOrigin: http.trustConfiguredBaseUrlOrigin || http.allowPrivateNetwork,
      });
      return fetchWithSsrFGuard({
        url,
        timeoutMs,
        requireHttps: true,
        policy: { allowedOrigins: policy?.allowedOrigins },
        resolveDispatcherPolicy: (target) =>
          target.origin === origin ? http.dispatcherPolicy : undefined,
        fetchImpl: (input, init) => {
          const target = new URL(input instanceof Request ? input.url : input);
          return fetchWithRuntimeDispatcherOrMockedGlobal(
            input,
            target.origin === origin ? { ...init, headers: http.headers } : init,
          );
        },
      });
    },
    useNativeAuth,
  };
}

export function resolveTrustedGoogleGenerativeAiBaseUrl(baseUrl?: string): string {
  const normalized = normalizeGoogleGenerativeAiBaseUrl(baseUrl) ?? DEFAULT_GOOGLE_API_BASE_URL;
  const url = URL.parse(normalized);
  if (!url) {
    throw new Error(
      "Google Generative AI baseUrl must be a valid https URL on generativelanguage.googleapis.com",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "generativelanguage.googleapis.com"
  ) {
    throw new Error(
      "Google Generative AI baseUrl must use https://generativelanguage.googleapis.com",
    );
  }
  return normalized;
}

export function resolveGoogleGenerativeAiHttpRequestConfig(params: {
  apiKey: string;
  baseUrl?: string;
  providerHeaders?: ModelProviderConfig["headers"];
  headers?: Parameters<typeof resolveProviderHttpRequestConfig>[0]["headers"];
  request?: ProviderRequestTransportOverrides & {
    allowPrivateNetwork?: boolean;
  };
  capability: "image" | "audio" | "video" | "other";
  transport: "http" | "media-understanding";
}) {
  const baseUrl = resolveTrustedGoogleGenerativeAiBaseUrl(params.baseUrl);
  return resolveProviderHttpRequestConfig({
    baseUrl,
    defaultBaseUrl: DEFAULT_GOOGLE_API_BASE_URL,
    allowPrivateNetwork: params.request?.allowPrivateNetwork,
    providerHeaders: params.providerHeaders,
    headers: params.headers,
    request: params.request,
    defaultHeaders: {
      ...parseGeminiAuth(params.apiKey).headers,
      ...resolveGoogleApiClientHeaders({
        baseUrl,
        api: "google-generative-ai",
        capability: params.capability,
        transport: params.transport,
      }),
    },
    provider: "google",
    api: "google-generative-ai",
    capability: params.capability,
    transport: params.transport,
  });
}

export function extractGoogleApiErrorCode(error: unknown): number | undefined {
  const status = asOptionalRecord(error)?.status;
  if (typeof status === "number") {
    return status;
  }
  const message = error instanceof Error ? error.message : String(error);
  try {
    const parsed = asOptionalRecord(JSON.parse(message));
    const code =
      typeof parsed?.code === "number" ? parsed.code : asOptionalRecord(parsed?.error)?.code;
    return typeof code === "number" ? code : undefined;
  } catch {
    return /\b404\b/u.test(message) ? 404 : undefined;
  }
}

export function redactGoogleSdkError(error: unknown, headers: Headers): Error {
  // Preserve diagnostic metadata without retaining credential-bearing SDK causes or responses.
  const safeError = new Error(redactProviderResponseErrorText(formatErrorMessage(error), headers));
  safeError.name = redactProviderResponseErrorText(readErrorName(error) || "Error", headers);
  const code = extractErrorCode(error);
  Object.assign(safeError, {
    status: extractGoogleApiErrorCode(error),
    ...(code ? { code: redactProviderResponseErrorText(code, headers) } : {}),
  });
  return safeError;
}
