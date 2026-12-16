import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function isOfficialOpenAIResponsesBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) {
    return false;
  }
  const url = URL.parse(baseUrl);
  return (
    url !== null &&
    url.origin === "https://api.openai.com" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    url.pathname.replace(/\/+$/, "") === "/v1"
  );
}
export function supportsNativeOpenAIResponsesEndpoint(params: {
  provider: string;
  api: string;
  baseUrl?: string;
}): boolean {
  return (
    params.provider.trim().toLowerCase() === "openai" &&
    params.api === "openai-responses" &&
    isOfficialOpenAIResponsesBaseUrl(params.baseUrl)
  );
}

export function hasPersistentReasoningRoute(model: {
  api?: string;
  baseUrl?: string;
  params?: Record<string, unknown>;
}): boolean {
  const route = model.params?.persistentReasoning;
  return (
    isRecord(route) &&
    route.deadline === "24h" &&
    route.api === model.api &&
    route.baseUrl === model.baseUrl
  );
}
