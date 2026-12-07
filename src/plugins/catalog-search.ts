import { ClawHubRequestError, fetchClawHubJson } from "../infra/clawhub-client.js";
import {
  searchClawHubPackages,
  type ClawHubPackageSearchResult,
} from "../infra/clawhub-packages.js";

const DEFAULT_PLUGIN_SEARCH_LIMIT = 20;
const MAX_PLUGIN_SEARCH_LIMIT = 100;

export async function searchInstallablePluginPackages(params: {
  query: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<ClawHubPackageSearchResult[]> {
  const limit =
    !Number.isFinite(params.limit) || !params.limit || params.limit <= 0
      ? DEFAULT_PLUGIN_SEARCH_LIMIT
      : Math.min(Math.max(Math.trunc(params.limit), 1), MAX_PLUGIN_SEARCH_LIMIT);
  const { query, signal } = params;
  let results: ClawHubPackageSearchResult[];
  let legacy = false;
  try {
    const response = await fetchClawHubJson<{ results?: ClawHubPackageSearchResult[] }>({
      path: "/api/v1/plugins/search",
      search: { q: query.trim(), limit: String(limit) },
      signal,
    });
    results = response.results ?? [];
  } catch (error) {
    if (!(error instanceof ClawHubRequestError) || error.status !== 404) {
      throw error;
    }
    legacy = true;
    const families = ["code-plugin", "bundle-plugin"] as const;
    const groups = await Promise.all(
      families.map((family) => searchClawHubPackages({ query, family, limit, signal })),
    );
    results = groups.flat();
  }
  const byName = new Map<string, ClawHubPackageSearchResult>();
  for (const entry of results) {
    const existing = byName.get(entry.package.name);
    if (!existing || entry.score > existing.score) {
      byName.set(entry.package.name, entry);
    }
  }
  if (legacy) {
    return [...byName.values()].toSorted((a, b) => b.score - a.score).slice(0, limit);
  }
  return results
    .filter(
      (entry) => byName.get(entry.package.name) === entry && byName.delete(entry.package.name),
    )
    .slice(0, limit);
}
