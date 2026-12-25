import { LruCache } from "../infra/lru-cache.js";
import { normalizeCatalogIconUrl } from "../shared/catalog-icon-url.js";

export { normalizeCatalogIconUrl };

const MAX_CATALOG_ICON_URLS = 1_024;

const catalogIconUrls = new LruCache<string>(MAX_CATALOG_ICON_URLS);

export function registerClawHubCatalogIconUrls(values: Iterable<string | undefined>): void {
  for (const value of values) {
    if (!value) {
      continue;
    }
    const normalized = normalizeCatalogIconUrl(value);
    if (!normalized) {
      continue;
    }
    catalogIconUrls.set(normalized, normalized);
  }
}

export function resolveClawHubCatalogIconUrl(value: string): string | undefined {
  const normalized = normalizeCatalogIconUrl(value);
  return normalized ? catalogIconUrls.peek(normalized) : undefined;
}
