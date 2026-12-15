export function isNativeOpenAIEndpoint(model: { provider?: string; baseUrl?: string }): boolean {
  const baseUrl = model.baseUrl?.trim();
  if (!baseUrl) {
    return model.provider === "openai";
  }
  const endpoint = URL.parse(baseUrl);
  return (
    endpoint?.protocol === "https:" &&
    (endpoint.hostname === "api.openai.com" || endpoint.hostname.endsWith(".api.openai.com"))
  );
}

export function isAzureOpenAICompatibleHost(hostname: string): boolean {
  return (
    hostname.endsWith(".openai.azure.com") ||
    hostname.endsWith(".services.ai.azure.com") ||
    hostname.endsWith(".cognitiveservices.azure.com")
  );
}
