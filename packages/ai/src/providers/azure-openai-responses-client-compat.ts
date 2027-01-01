export function isTraditionalAzureOpenAIHost(hostname: string): boolean {
  return (
    hostname.endsWith(".openai.azure.com") || hostname.endsWith(".cognitiveservices.azure.com")
  );
}

/** Bearer endpoints use the OpenAI client; the rest use AzureOpenAI, which sends `api-key`. */
export function resolveAzureOpenAICredentialHeader(baseUrl: string): "authorization" | "api-key" {
  const url = URL.parse(baseUrl);
  if (!url || isTraditionalAzureOpenAIHost(url.hostname)) {
    return "api-key";
  }

  const hostname = url.hostname.toLowerCase();
  const isFoundryHost =
    hostname.endsWith(".services.ai.azure.com") ||
    hostname.endsWith(".api.cognitive.microsoft.com");
  if (!isFoundryHost) {
    return "api-key";
  }

  const normalizedPath = url.pathname.replace(/\/+$/, "");
  return normalizedPath.endsWith("/openai/v1") ? "authorization" : "api-key";
}
