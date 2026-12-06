import {
  searchClawHubPackages,
  type ClawHubPackageFamily,
  type ClawHubPackageSearchResult,
} from "../infra/clawhub-packages.js";

const INSTALLABLE_PLUGIN_FAMILIES: readonly ClawHubPackageFamily[] = [
  "code-plugin",
  "bundle-plugin",
];
const DEFAULT_PLUGIN_SEARCH_LIMIT = 20;
const MAX_PLUGIN_SEARCH_LIMIT = 100;

function getCatalogRankingTier(entry: ClawHubPackageSearchResult): number {
  if (entry.package.isOfficial || entry.package.channel === "official") {
    return 0;
  }
  if (typeof entry.package.featuredAt === "number") {
    return 1;
  }
  return 2;
}

function compareCrossFamilyCandidates(
  left: ClawHubPackageSearchResult,
  right: ClawHubPackageSearchResult,
): number {
  const tierDiff = getCatalogRankingTier(left) - getCatalogRankingTier(right);
  if (tierDiff !== 0) {
    return tierDiff;
  }
  return right.score - left.score;
}

export async function searchInstallablePluginPackages(params: {
  query: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<ClawHubPackageSearchResult[]> {
  const limit =
    !Number.isFinite(params.limit) || !params.limit || params.limit <= 0
      ? DEFAULT_PLUGIN_SEARCH_LIMIT
      : Math.min(Math.max(Math.trunc(params.limit), 1), MAX_PLUGIN_SEARCH_LIMIT);
  const groups = await Promise.all(
    INSTALLABLE_PLUGIN_FAMILIES.map((family) =>
      searchClawHubPackages({
        query: params.query,
        family,
        limit,
        signal: params.signal,
      }),
    ),
  );

  // Deduplicate packages appearing in multiple families while keeping the best candidate.
  const bestByName = new Map<string, ClawHubPackageSearchResult>();
  for (const group of groups) {
    for (const entry of group) {
      const existing = bestByName.get(entry.package.name);
      if (!existing || compareCrossFamilyCandidates(entry, existing) < 0) {
        bestByName.set(entry.package.name, entry);
      }
    }
  }

  // Keep each family's authoritative ClawHub ranking order, retaining only the winning
  // duplicate entry once.
  const seen = new Set<string>();
  const queues = groups.map((group) =>
    group.filter((entry) => {
      if (bestByName.get(entry.package.name) !== entry || seen.has(entry.package.name)) {
        return false;
      }
      seen.add(entry.package.name);
      return true;
    }),
  );

  // K-way merge across families: strictly preserves within-family order from ClawHub
  // while comparing queue heads by official/featured tier, then score, then family order.
  const cursors = queues.map(() => 0);
  const merged: ClawHubPackageSearchResult[] = [];
  while (merged.length < limit) {
    let bestGroupIndex = -1;
    let bestEntry: ClawHubPackageSearchResult | undefined;
    for (let groupIndex = 0; groupIndex < queues.length; groupIndex += 1) {
      const candidate = queues[groupIndex][cursors[groupIndex]];
      if (!candidate) {
        continue;
      }
      if (!bestEntry || compareCrossFamilyCandidates(candidate, bestEntry) < 0) {
        bestEntry = candidate;
        bestGroupIndex = groupIndex;
      }
    }
    if (bestGroupIndex === -1 || !bestEntry) {
      break;
    }
    merged.push(bestEntry);
    cursors[bestGroupIndex] += 1;
  }
  return merged;
}
