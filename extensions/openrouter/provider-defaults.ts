export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export function isOpenRouterCatalogRoute(route: {
  api?: string | null;
  baseUrl?: string | null;
}): boolean {
  return (
    (route.api == null || route.api === "openai-completions") &&
    (route.baseUrl == null || route.baseUrl === OPENROUTER_BASE_URL)
  );
}
