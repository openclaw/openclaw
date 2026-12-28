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
