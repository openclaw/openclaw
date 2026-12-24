import { PLUGIN_CATEGORY_SLUGS } from "./categories.js";

type CatalogEntry = {
  id: string;
  catalog: {
    packageName?: string;
    official?: boolean;
    downloads?: number;
    categoryRanks?: Record<string, number>;
  };
};

export function usesPluginCatalogOrder(
  intent: string | undefined,
  category?: string | null,
): boolean {
  return (
    intent === "all" ||
    (intent === "official" &&
      category !== "other" &&
      PLUGIN_CATEGORY_SLUGS.some((slug) => slug === category))
  );
}

export function comparePluginCatalogEntries(
  left: CatalogEntry,
  right: CatalogEntry,
  category?: string | null,
): number {
  if (category) {
    const leftRank = left.catalog.categoryRanks?.[category] ?? Number.MAX_SAFE_INTEGER;
    const rightRank = right.catalog.categoryRanks?.[category] ?? Number.MAX_SAFE_INTEGER;
    if (leftRank !== rightRank) {
      return leftRank - rightRank;
    }
    if (Boolean(left.catalog.official) !== Boolean(right.catalog.official)) {
      return left.catalog.official ? -1 : 1;
    }
  }
  const downloads = (right.catalog.downloads ?? 0) - (left.catalog.downloads ?? 0);
  const leftIdentity = left.catalog.packageName ?? left.id;
  const rightIdentity = right.catalog.packageName ?? right.id;
  return downloads || (leftIdentity < rightIdentity ? -1 : leftIdentity > rightIdentity ? 1 : 0);
}
