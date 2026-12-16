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

type ResponsesEndpoint = {
  provider: string;
  api: string;
  baseUrl?: string;
};

export function resolveOfficialOpenAIResponsesApi(params: ResponsesEndpoint): string | undefined {
  return params.provider.trim().toLowerCase() === "openai" &&
    isOfficialOpenAIResponsesBaseUrl(params.baseUrl)
    ? params.api
    : undefined;
}

export function supportsNativeOpenAIResponsesEndpoint(params: ResponsesEndpoint): boolean {
  return resolveOfficialOpenAIResponsesApi(params) === "openai-responses";
}

export function supportsPersistentOpenAIResponsesEndpoint(params: ResponsesEndpoint): boolean {
  return (
    supportsNativeOpenAIResponsesEndpoint(params) ||
    (params.api === "openai-responses" && params.provider.trim().toLowerCase() === "clawrouter")
  );
}
