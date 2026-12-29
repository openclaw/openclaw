import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

export const DEFAULT_GOOGLE_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const GOOGLE_GENERATIVE_LANGUAGE_HOST = "generativelanguage.googleapis.com";

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

export function normalizeGoogleApiBaseUrl(baseUrl?: string): string {
  const raw = trimTrailingSlashes(baseUrl?.trim() || DEFAULT_GOOGLE_API_BASE_URL);
  const url = URL.parse(raw);
  if (!url) {
    return raw;
  }
  url.hash = "";
  url.search = "";
  if (
    url.hostname.toLowerCase() === GOOGLE_GENERATIVE_LANGUAGE_HOST &&
    trimTrailingSlashes(url.pathname || "") === ""
  ) {
    url.pathname = "/v1beta";
  }
  return trimTrailingSlashes(url.toString());
}

export function resolveGoogleToolSchemaPolicy(
  route: { api?: string; provider?: string; baseUrl?: string },
  profile: unknown,
  endpointClass: () => string,
): "native" | "strict" | undefined {
  if (
    route.api !== "google-generative-ai" &&
    route.api !== "google-vertex" &&
    route.api !== "google-interactions"
  ) {
    return undefined;
  }
  const provider = normalizeOptionalLowercaseString(route.provider);
  const strictProfile = normalizeOptionalLowercaseString(profile);
  if (
    provider === "google-gemini-cli" ||
    provider === "gemini-cli" ||
    provider === "google-antigravity" ||
    strictProfile === "gemini" ||
    strictProfile === "llamacpp"
  ) {
    return "strict";
  }
  const url = route.baseUrl ? URL.parse(route.baseUrl) : null;
  if (!url || url.protocol !== "https:" || url.port) {
    return "strict";
  }
  if (url.hostname === GOOGLE_GENERATIVE_LANGUAGE_HOST) {
    return route.api !== "google-vertex" && /^\/(?:v1(?:beta|alpha)?\/?)?$/.test(url.pathname)
      ? "native"
      : "strict";
  }
  return route.api !== "google-interactions" &&
    url.hostname.endsWith(".googleapis.com") &&
    endpointClass() === "google-vertex"
    ? "native"
    : "strict";
}
