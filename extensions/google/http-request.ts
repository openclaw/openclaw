import {
  resolveProviderHttpRequestConfig,
  sanitizeConfiguredModelProviderRequest,
  type ProviderRequestTransportOverrides,
} from "openclaw/plugin-sdk/provider-http";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { parseGeminiAuth } from "./gemini-auth.js";
import { resolveGoogleApiClientHeaders } from "./google-api-client-header.js";
import {
  DEFAULT_GOOGLE_API_BASE_URL,
  normalizeGoogleGenerativeAiBaseUrl,
  resolveGoogleGenerativeAiSdkHttpOptions,
} from "./src/google-api-base-url.js";

// @google/genai merges these defaults by exact key before appending them to HTTP headers.
const SDK_HEADER_NAMES = new Map([
  ["content-type", "Content-Type"],
  ["user-agent", "User-Agent"],
]);

export function resolveGoogleGenerationSdkHttpOptions(
  provider: ModelProviderConfig | undefined,
  capability: "audio" | "video",
) {
  const options = resolveGoogleGenerativeAiSdkHttpOptions(provider?.baseUrl);
  const { headers } = resolveProviderHttpRequestConfig({
    baseUrl: options.baseUrl,
    defaultBaseUrl: DEFAULT_GOOGLE_API_BASE_URL,
    provider: "google",
    api: "google-generative-ai",
    capability,
    providerHeaders: provider?.headers,
    request: sanitizeConfiguredModelProviderRequest({
      headers: provider?.request?.headers,
      auth: provider?.request?.auth,
    }),
  });
  const sdkHeaders: Record<string, string> = {};
  for (const [name, value] of headers) {
    sdkHeaders[SDK_HEADER_NAMES.get(name) ?? name] = value;
  }
  return { ...options, headers: sdkHeaders };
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
