export function normalizeEmbeddingDestinationKey(baseUrl: string): string | undefined {
  const parsed = URL.parse(baseUrl);
  if (!parsed) {
    return undefined;
  }
  const hostname = parsed.hostname.toLowerCase();
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const pathname = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/$/, "");
  return `${parsed.protocol}//${hostname}:${port}${pathname}${parsed.search}`;
}

export function embeddingProviderOwnsDestination(params: {
  baseUrl: string;
  providerBaseUrl: string;
}): boolean {
  const baseUrlKey = normalizeEmbeddingDestinationKey(params.baseUrl);
  const providerBaseUrlKey = normalizeEmbeddingDestinationKey(params.providerBaseUrl);
  return baseUrlKey !== undefined && baseUrlKey === providerBaseUrlKey;
}

export function resolveEmbeddingEndpointUrl(baseUrl: string, endpoint: string): string {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/${endpoint.replace(/^\/+/, "")}`;
  url.hash = "";
  return url.toString();
}

export function resolveEmbeddingDestinationKey(
  baseUrl: string | undefined,
  endpoint = "embeddings",
): string | undefined {
  const trimmed = baseUrl?.trim();
  const normalized = trimmed ? trimmed.replace(/\/+$/u, "") : undefined;
  if (!normalized) {
    return undefined;
  }
  try {
    return normalizeEmbeddingDestinationKey(resolveEmbeddingEndpointUrl(normalized, endpoint));
  } catch {
    return undefined;
  }
}
