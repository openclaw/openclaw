import { record } from "./lease.js";
import { identifier } from "./plan.js";

export const MAX_AVAILABLE_PROVIDERS = 6;
export const FALLBACK_CONCURRENCY = 3;

const PROVIDER_ALIASES: Record<string, string> = {
  boat: "ascii-box",
};

const FAILED_PROVIDER_RE = /^([a-z0-9][a-z0-9._-]{0,63})\s+requires\b/iu;

function normalizeProvider(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed || !identifier.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function canonicalProvider(value: string): string {
  const lower = value.toLowerCase();
  return PROVIDER_ALIASES[lower] ?? lower;
}

function timestampMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0;
}

function arrayField(data: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(data)) {
    return data;
  }
  if (!record(data)) {
    return [];
  }
  for (const key of keys) {
    if (Array.isArray(data[key])) {
      return data[key];
    }
  }
  return [];
}

function rankRecords(
  items: unknown[],
  timeKeys: readonly string[],
  excluded: ReadonlySet<string>,
): string[] {
  const stats = new Map<
    string,
    { name: string; latest: number; count: number; firstIndex: number }
  >();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!record(item)) {
      continue;
    }
    const provider = normalizeProvider(item.provider);
    if (!provider) {
      continue;
    }
    const canonical = canonicalProvider(provider);
    if (excluded.has(canonical)) {
      continue;
    }
    let latest = 0;
    for (const key of timeKeys) {
      const ts = timestampMs(item[key]);
      if (ts > latest) {
        latest = ts;
      }
    }
    const existing = stats.get(canonical);
    if (existing) {
      existing.count += 1;
      if (latest > existing.latest) {
        existing.latest = latest;
      }
    } else {
      stats.set(canonical, { name: provider, latest, count: 1, firstIndex: i });
    }
  }
  return [...stats.values()]
    .toSorted(
      (a, b) =>
        b.latest - a.latest ||
        b.count - a.count ||
        a.firstIndex - b.firstIndex ||
        a.name.localeCompare(b.name),
    )
    .map((entry) => entry.name);
}

function brokeredProviders(data: unknown, excluded: ReadonlySet<string>): string[] {
  const items = arrayField(data, ["providers"]);
  const names: string[] = [];
  for (const item of items) {
    if (!record(item)) {
      continue;
    }
    const provider = normalizeProvider(item.provider);
    if (!provider || excluded.has(canonicalProvider(provider))) {
      continue;
    }
    const auth = record(item.authentication) ? item.authentication : undefined;
    const routes = auth && Array.isArray(auth.routes) ? auth.routes : [];
    const hasBrokeredRoute = routes.some((route) => record(route) && route.route === "brokered");
    const coordinatorSupported =
      item.coordinator === "supported" || item.coordinator === "required";
    if (hasBrokeredRoute || coordinatorSupported) {
      names.push(provider);
    }
  }
  return names.toSorted((a, b) => a.localeCompare(b));
}

export function parseFailedProvider(message: string): string | undefined {
  const match = FAILED_PROVIDER_RE.exec(message.trim());
  return match ? normalizeProvider(match[1]) : undefined;
}

export function extractLeaseRows(data: unknown): Record<string, unknown>[] | undefined {
  const rows = record(data) ? (data.leases ?? data.machines) : data;
  if (!Array.isArray(rows) || !rows.every(record)) {
    return undefined;
  }
  return rows;
}

export function extractCandidateProviders(input: {
  history?: unknown;
  claims?: unknown;
  providers?: unknown;
  brokerAuthenticated?: boolean;
  exclude?: readonly (string | undefined)[];
  limit?: number;
}): string[] {
  const excluded = new Set<string>();
  for (const raw of input.exclude ?? []) {
    const provider = normalizeProvider(raw);
    if (provider) {
      excluded.add(canonicalProvider(provider));
    }
  }
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (list: readonly string[]) => {
    for (const provider of list) {
      const canonical = canonicalProvider(provider);
      if (excluded.has(canonical) || seen.has(canonical)) {
        continue;
      }
      seen.add(canonical);
      ordered.push(provider);
    }
  };
  add(
    rankRecords(
      arrayField(input.history, ["runs", "history"]),
      ["startedAt", "createdAt", "updatedAt", "finishedAt", "ts"],
      excluded,
    ),
  );
  add(
    rankRecords(
      arrayField(input.claims, ["claims"]),
      ["lastUsedAt", "claimedAt", "updatedAt"],
      excluded,
    ),
  );
  if (input.brokerAuthenticated) {
    add(brokeredProviders(input.providers, excluded));
  }
  const limit = Math.max(1, input.limit ?? MAX_AVAILABLE_PROVIDERS);
  return ordered.slice(0, limit);
}

export function mergeProviderLeases(
  entries: ReadonlyArray<{ provider: string; rows: ReadonlyArray<Record<string, unknown>> }>,
): Record<string, unknown>[] {
  const merged: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    for (const row of entry.rows) {
      const existingProvider =
        typeof row.provider === "string" && row.provider.trim() ? row.provider.trim() : "";
      const provider = existingProvider || entry.provider;
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (id) {
        const key = canonicalProvider(provider) + ":" + id;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
      }
      merged.push(existingProvider ? row : { ...row, provider });
    }
  }
  return merged;
}

export async function listAcrossProviders(
  candidates: readonly string[],
  runOne: (provider: string) => Promise<Record<string, unknown>[] | undefined>,
  options: { concurrency?: number; signal?: AbortSignal } = {},
): Promise<{ leases: Record<string, unknown>[]; providers: string[] } | undefined> {
  if (!candidates.length) {
    return undefined;
  }
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? FALLBACK_CONCURRENCY, candidates.length),
  );
  const results: Array<{ provider: string; rows: Record<string, unknown>[] } | undefined> =
    Array.from({ length: candidates.length });
  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      options.signal?.throwIfAborted();
      const index = next++;
      const provider = candidates[index];
      if (!provider) {
        continue;
      }
      try {
        const rows = await runOne(provider);
        if (rows) {
          results[index] = { provider, rows };
        }
      } catch (error) {
        if (options.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          throw error;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const succeeded = results.filter(
    (entry): entry is { provider: string; rows: Record<string, unknown>[] } => Boolean(entry),
  );
  if (!succeeded.length) {
    return undefined;
  }
  return {
    leases: mergeProviderLeases(succeeded),
    providers: succeeded.map((entry) => entry.provider),
  };
}
