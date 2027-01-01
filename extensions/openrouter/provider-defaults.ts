export const OPENROUTER_IMAGE_DEFAULT = "google/gemini-3.1-flash-image";
const OPENROUTER_LEGACY_BASE_URL = "https://openrouter.ai/v1";
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export function normalizeOpenRouterBaseUrl(baseUrl: string | undefined): string | undefined {
  const normalized = baseUrl?.trim().replace(/\/+$/, "");
  if (!normalized) {
    return undefined;
  }
  if (normalized === OPENROUTER_BASE_URL || normalized === OPENROUTER_LEGACY_BASE_URL) {
    return OPENROUTER_BASE_URL;
  }
  return undefined;
}

export function isOpenRouterCatalogRoute(route: {
  api?: string | null;
  baseUrl?: string | null;
}): boolean {
  return (
    (route.api == null || route.api === "openai-completions") &&
    (route.baseUrl == null || route.baseUrl === OPENROUTER_BASE_URL)
  );
}
