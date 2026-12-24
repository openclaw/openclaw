// Lightweight Google API URL normalization shared by provider contract surfaces.
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export const DEFAULT_GOOGLE_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

function isGoogleGenerativeAiUrl(url: URL): boolean {
  return (
    url.protocol === "https:" && url.hostname.toLowerCase() === "generativelanguage.googleapis.com"
  );
}

/** Exact official AI Studio request root eligible for native provider behavior. */
export function isOfficialGoogleAiStudioBaseUrl(baseUrl?: string | null): boolean {
  const raw = normalizeOptionalString(baseUrl) ?? DEFAULT_GOOGLE_API_BASE_URL;
  const url = URL.parse(raw);
  const href = url ? trimTrailingSlashes(url.href) : undefined;
  return (
    href === "https://generativelanguage.googleapis.com" || href === DEFAULT_GOOGLE_API_BASE_URL
  );
}

const GOOGLE_VERTEX_HOST = "aiplatform.googleapis.com";
const GOOGLE_VERTEX_REGION_HOST_SUFFIX = "-aiplatform.googleapis.com";
const GOOGLE_VERTEX_MULTI_REGION_HOSTS = new Set([
  "aiplatform.eu.rep.googleapis.com",
  "aiplatform.us.rep.googleapis.com",
]);

export function isGoogleVertexHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === GOOGLE_VERTEX_HOST ||
    normalized.endsWith(GOOGLE_VERTEX_REGION_HOST_SUFFIX) ||
    GOOGLE_VERTEX_MULTI_REGION_HOSTS.has(normalized)
  );
}

function resolveGoogleVertexBaseUrlLocation(baseUrl?: string | null): string | undefined {
  const raw = normalizeOptionalString(baseUrl);
  // Template endpoints retain the explicit option or environment location.
  if (!raw || raw.includes("{location}")) {
    return undefined;
  }
  const url = URL.parse(raw);
  if (!url || !isGoogleVertexHostname(url.hostname)) {
    return undefined;
  }
  if (url.hostname === GOOGLE_VERTEX_HOST) {
    return "global";
  }
  return GOOGLE_VERTEX_MULTI_REGION_HOSTS.has(url.hostname)
    ? url.hostname.split(".")[1]
    : url.hostname.slice(0, -GOOGLE_VERTEX_REGION_HOST_SUFFIX.length);
}

export function isGoogleVertexBaseUrl(baseUrl?: string | null): boolean {
  const raw = normalizeOptionalString(baseUrl);
  if (!raw) {
    return false;
  }
  const url = URL.parse(raw);
  return url !== null && isGoogleVertexHostname(url.hostname);
}

export function resolveGoogleVertexProjectId(params?: {
  project?: unknown;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  const env = params?.env ?? process.env;
  return (
    normalizeOptionalString(params?.project) ||
    normalizeOptionalString(env.GOOGLE_CLOUD_PROJECT) ||
    normalizeOptionalString(env.GCLOUD_PROJECT)
  );
}

export function resolveGoogleVertexLocationId(params?: {
  location?: unknown;
  baseUrl?: string | null;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  const env = params?.env ?? process.env;
  return (
    normalizeOptionalString(params?.location) ||
    resolveGoogleVertexBaseUrlLocation(params?.baseUrl) ||
    normalizeOptionalString(env.GOOGLE_CLOUD_LOCATION)
  );
}

export function hasGoogleVertexEndpointConfig(params?: {
  baseUrl?: string | null;
  env?: NodeJS.ProcessEnv;
}): boolean {
  return Boolean(resolveGoogleVertexProjectId(params) && resolveGoogleVertexLocationId(params));
}

export function normalizeGoogleVertexEndpointBaseUrl(
  baseUrl: string,
  options?: { preserveProxyPath?: boolean },
): string {
  const trimmed = trimTrailingSlashes(baseUrl);
  const url = URL.parse(trimmed);
  if (!url) {
    return trimmed;
  }
  if (!options?.preserveProxyPath || isGoogleVertexHostname(url.hostname)) {
    return url.origin;
  }
  if (/\/v1(?:beta1)?$/iu.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/v1(?:beta1)?$/iu, "");
    return trimTrailingSlashes(url.toString());
  }
  return trimmed;
}

export function normalizeGoogleApiBaseUrl(baseUrl?: string): string {
  const raw = trimTrailingSlashes(normalizeOptionalString(baseUrl) || DEFAULT_GOOGLE_API_BASE_URL);
  const url = URL.parse(raw);
  if (!url) {
    return raw;
  }
  url.hash = "";
  url.search = "";
  url.username = "";
  url.password = "";
  if (isGoogleGenerativeAiUrl(url)) {
    const normalizedPath = trimTrailingSlashes(url.pathname || "");
    url.pathname = normalizedPath || "/v1beta";
  }
  return trimTrailingSlashes(url.toString());
}

export function isGoogleGenerativeAiApi(api?: string | null): boolean {
  return api === "google-generative-ai";
}

export function normalizeGoogleGenerativeAiBaseUrl(baseUrl?: string): string | undefined {
  const raw = normalizeOptionalString(baseUrl);
  if (!raw) {
    return undefined;
  }

  const normalized = normalizeGoogleApiBaseUrl(raw);
  const url = URL.parse(normalized);
  if (url) {
    if (isGoogleGenerativeAiUrl(url)) {
      url.pathname = trimTrailingSlashes(url.pathname || "").replace(/\/openai$/i, "") || "/v1beta";
      return trimTrailingSlashes(url.toString());
    }
  }

  return normalized;
}

/** Keep configured API version paths intact instead of appending the SDK default. */
export function resolveGoogleGenerativeAiSdkHttpOptions(baseUrl?: string): {
  baseUrl?: string;
  apiVersion: string;
} {
  const normalized = normalizeGoogleGenerativeAiBaseUrl(baseUrl);
  if (!normalized) {
    return { apiVersion: "v1beta" };
  }
  const path = URL.parse(normalized)?.pathname ?? normalized;
  return {
    baseUrl: normalized,
    apiVersion: /(?:^|\/)v\d+(?:(?:alpha|beta)\d*)?(?:\/|$)/i.test(path) ? "" : "v1beta",
  };
}

export function resolveGoogleVertexOrigin(location: string): string {
  if (location === "global") {
    return "https://aiplatform.googleapis.com";
  }
  // Multi-region locations (eu, us) use the dedicated .rep.googleapis.com host
  // with the location embedded in the host, matching @google/genai SDK behavior.
  // A regional prefix (eu-aiplatform.googleapis.com) returns an HTML 404.
  if (location === "eu" || location === "us") {
    return `https://aiplatform.${location}.rep.googleapis.com`;
  }
  return `https://${location}-aiplatform.googleapis.com`;
}
