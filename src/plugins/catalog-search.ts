import {
  searchClawHubPackages,
  type ClawHubPackageFamily,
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
  const search = (family: ClawHubPackageFamily) =>
    searchClawHubPackages({ query: params.query, family, limit, signal: params.signal });
  const [code, bundle] = await Promise.all([search("code-plugin"), search("bundle-plugin")]);
  const byName = new Map<string, ClawHubPackageSearchResult>();
  for (const entry of [...code, ...bundle]) {
    const existing = byName.get(entry.package.name);
    if (!existing || entry.score > existing.score) {
      byName.set(entry.package.name, entry);
    }
  }
  const takeBest = (entry: ClawHubPackageSearchResult) =>
    byName.get(entry.package.name) === entry && byName.delete(entry.package.name);
  const codes = code.filter(takeBest);
  const bundles = bundle.filter(takeBest);
  const merged: ClawHubPackageSearchResult[] = [];
  // Compare only the family heads: ClawHub's ranking within each family is not score order.
  for (let c = 0, b = 0; merged.length < limit;) {
    const left = codes[c];
    const right = bundles[b];
    if (left && (!right || left.score >= right.score)) {
      merged.push(left);
      c++;
    } else if (right) {
      merged.push(right);
      b++;
    } else {
      break;
    }
  }
  return merged;
}
