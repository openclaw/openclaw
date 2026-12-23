import { DEFAULT_AZURE_OPENAI_API_VERSION } from "../transports/openai-responses-contracts.js";

export function isTraditionalAzureOpenAIHost(hostname: string): boolean {
  return (
    hostname.endsWith(".openai.azure.com") || hostname.endsWith(".cognitiveservices.azure.com")
  );
}

export function isOpenAICompatibleAzureResponsesBaseUrl(baseUrl: string): boolean {
  const url = URL.parse(baseUrl);
  if (!url || isTraditionalAzureOpenAIHost(url.hostname)) {
    return false;
  }

  const hostname = url.hostname.toLowerCase();
  const isFoundryHost =
    hostname.endsWith(".services.ai.azure.com") ||
    hostname.endsWith(".api.cognitive.microsoft.com");
  if (!isFoundryHost) {
    return false;
  }

  const normalizedPath = url.pathname.replace(/\/+$/, "");
  return normalizedPath === "/openai/v1" || normalizedPath.endsWith("/openai/v1");
}

type AzureResponsesClientRoute = { baseUrl: string; apiVersion: string | undefined };

function resolveAzureResponsesClientRoute(
  baseUrl: string,
  version: string,
): AzureResponsesClientRoute {
  return {
    baseUrl,
    apiVersion: isOpenAICompatibleAzureResponsesBaseUrl(baseUrl) ? undefined : version,
  };
}

export function resolveAzureOpenAIApiVersion(env = process.env): string {
  return env.AZURE_OPENAI_API_VERSION?.trim() || DEFAULT_AZURE_OPENAI_API_VERSION;
}

export function resolveManagedAzureResponsesConfig(baseUrl: string): AzureResponsesClientRoute {
  return resolveAzureResponsesClientRoute(
    baseUrl.replace(/\/+$/u, ""),
    resolveAzureOpenAIApiVersion(),
  );
}

export function normalizeAzureBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const url = URL.parse(trimmed);
  if (!url) {
    throw new Error(`Invalid Azure OpenAI base URL: ${baseUrl}`);
  }

  const normalizedPath = url.pathname.replace(/\/+$/, "");

  if (
    isTraditionalAzureOpenAIHost(url.hostname) &&
    (normalizedPath === "" || normalizedPath === "/" || normalizedPath === "/openai")
  ) {
    url.pathname = "/openai/v1";
    url.search = "";
  }

  return url.toString().replace(/\/+$/, "");
}

export function resolveAzureResponsesConfig(
  modelBaseUrl: string | undefined,
  options?: { azureApiVersion?: string; azureResourceName?: string; azureBaseUrl?: string },
): AzureResponsesClientRoute {
  const apiVersion = options?.azureApiVersion || process.env.AZURE_OPENAI_API_VERSION || "v1";

  const baseUrl =
    options?.azureBaseUrl?.trim() || process.env.AZURE_OPENAI_BASE_URL?.trim() || undefined;
  const resourceName = options?.azureResourceName || process.env.AZURE_OPENAI_RESOURCE_NAME;
  if (!baseUrl && resourceName && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(resourceName)) {
    throw new Error("Invalid Azure OpenAI resource name: expected a single DNS label");
  }

  const resolvedBaseUrl =
    baseUrl || (resourceName ? `https://${resourceName}.openai.azure.com/openai/v1` : modelBaseUrl);

  if (!resolvedBaseUrl) {
    throw new Error(
      "Azure OpenAI base URL is required. Set AZURE_OPENAI_BASE_URL or AZURE_OPENAI_RESOURCE_NAME, or pass azureBaseUrl, azureResourceName, or model.baseUrl.",
    );
  }

  return resolveAzureResponsesClientRoute(normalizeAzureBaseUrl(resolvedBaseUrl), apiVersion);
}

const resourceHost =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com)$/u;

export function isAzureWebIQEndpoint(
  baseUrl: string | undefined,
  azureTransport: boolean,
): boolean {
  if (!baseUrl) {
    return false;
  }
  let endpoint = baseUrl;
  if (azureTransport) {
    try {
      const route = resolveManagedAzureResponsesConfig(baseUrl);
      const packageRoute = resolveAzureResponsesConfig(baseUrl);
      if (
        packageRoute.baseUrl !== normalizeAzureBaseUrl(route.baseUrl) ||
        (route.apiVersion !== undefined &&
          route.apiVersion !== "v1" &&
          route.apiVersion !== "preview")
      ) {
        return false;
      }
      endpoint = route.baseUrl;
    } catch {
      return false;
    }
  }
  const url = URL.parse(endpoint);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !resourceHost.test(url.hostname) ||
    (url.pathname !== "/openai/v1" && url.pathname !== "/openai/v1/")
  ) {
    return false;
  }
  return true;
}
