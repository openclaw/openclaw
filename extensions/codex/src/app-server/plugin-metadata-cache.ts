import type { CodexAppServerRequestParams, v2 } from "./protocol.js";

// Matches the sibling app-inventory cache window: upstream refreshes its remote
// catalog in the background, so settled negatives must expire rather than deny
// a configured plugin for the whole process lifetime.
const CODEX_PLUGIN_METADATA_CACHE_TTL_MS = 60 * 60 * 1_000;

const metadataMethods = {
  "curated-global": "plugin/list",
  installed: "plugin/installed",
  search: "plugin/search",
} as const;

export type CodexPluginMetadataQueryKind = keyof typeof metadataMethods;

type CodexPluginMetadataMethod<QueryKind extends CodexPluginMetadataQueryKind> =
  (typeof metadataMethods)[QueryKind];

type CodexPluginMetadataRequestParams<QueryKind extends CodexPluginMetadataQueryKind> =
  CodexAppServerRequestParams<CodexPluginMetadataMethod<QueryKind>>;

export type CodexPluginSearchSnapshot = {
  hasMarketplace: boolean;
  match?: v2.PluginSearchResponse["data"][number];
  failure?: "ambiguous" | "incomplete" | "unavailable";
};

type CodexPluginMetadataResponse<QueryKind extends CodexPluginMetadataQueryKind> = {
  "curated-global": v2.PluginListResponse;
  installed: v2.PluginInstalledResponse;
  search: CodexPluginSearchSnapshot;
}[QueryKind];

type CodexPluginMetadataRequest<QueryKind extends CodexPluginMetadataQueryKind> = (
  method: CodexPluginMetadataMethod<QueryKind>,
  params: CodexPluginMetadataRequestParams<QueryKind>,
) => Promise<CodexPluginMetadataResponse<QueryKind>>;

type CodexPluginMetadataSnapshot<
  QueryKind extends CodexPluginMetadataQueryKind = CodexPluginMetadataQueryKind,
> = {
  appCacheKey: string;
  queryKind: QueryKind;
  response: CodexPluginMetadataResponse<QueryKind>;
};

type CachedCodexPluginMetadataEntry = {
  snapshot: CodexPluginMetadataSnapshot;
  expiresAtMs: number;
};

type LoadCodexPluginMetadataParams<QueryKind extends CodexPluginMetadataQueryKind> = {
  appCacheKey: string;
  queryKind: QueryKind;
  requestParams: CodexPluginMetadataRequestParams<QueryKind>;
  catalogScope?: string;
  request: CodexPluginMetadataRequest<QueryKind>;
  /**
   * Guards against fail-open responses: upstream plugin/list only warns when a
   * remote catalog fetch fails with omitted marketplaceKinds, returning local
   * marketplaces with empty marketplaceLoadErrors. Such a snapshot must not
   * settle for the process lifetime, or configured plugins never recover.
   */
  cacheable?: (response: CodexPluginMetadataResponse<QueryKind>) => boolean;
};

type InFlightCodexPluginMetadataLoad = {
  appCacheKey: string;
  promise: Promise<CodexPluginMetadataSnapshot>;
};

export class CodexPluginMetadataCache {
  private readonly entries = new Map<string, CachedCodexPluginMetadataEntry>();
  private readonly inFlight = new Map<string, InFlightCodexPluginMetadataLoad>();
  private readonly generations = new Map<string, number>();
  private clearGeneration = 0;

  constructor(private readonly nowMs: () => number = Date.now) {}

  read<QueryKind extends CodexPluginMetadataQueryKind>(
    appCacheKey: string,
    queryKind: QueryKind,
    requestParams?: CodexPluginMetadataRequestParams<QueryKind>,
    catalogScope?: string,
  ): CodexPluginMetadataSnapshot<QueryKind> | undefined {
    const entryKey = buildMetadataCacheEntryKey(
      appCacheKey,
      queryKind,
      requestParams,
      catalogScope,
    );
    const entry = this.entries.get(entryKey);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAtMs <= this.nowMs()) {
      this.entries.delete(entryKey);
      return undefined;
    }
    // The entry key binds the runtime, query kind, and installed request scope.
    return entry.snapshot as CodexPluginMetadataSnapshot<QueryKind>;
  }

  /** Returns a fresh snapshot or coalesces one catalog or installed-plugin request. */
  async load<QueryKind extends CodexPluginMetadataQueryKind>(
    params: LoadCodexPluginMetadataParams<QueryKind>,
  ): Promise<CodexPluginMetadataSnapshot<QueryKind>> {
    const entryKey = buildMetadataCacheEntryKey(
      params.appCacheKey,
      params.queryKind,
      params.requestParams,
      params.catalogScope,
    );
    const cached = this.read(
      params.appCacheKey,
      params.queryKind,
      params.requestParams,
      params.catalogScope,
    );
    if (cached) {
      return cached;
    }
    const pending = this.inFlight.get(entryKey);
    if (pending) {
      try {
        return (await pending.promise) as CodexPluginMetadataSnapshot<QueryKind>;
      } catch {
        if (this.inFlight.get(entryKey) === pending) {
          this.inFlight.delete(entryKey);
        }
        return await this.load(params);
      }
    }

    const generation = this.generations.get(params.appCacheKey) ?? 0;
    const clearGeneration = this.clearGeneration;
    const promise = (async () => {
      const response = await params.request(
        metadataMethods[params.queryKind],
        params.requestParams,
      );
      const snapshot = {
        appCacheKey: params.appCacheKey,
        queryKind: params.queryKind,
        response,
      } satisfies CodexPluginMetadataSnapshot<QueryKind>;
      // Settled snapshots survive until install invalidation, identity change,
      // TTL expiry, restart, or test reset — never a per-turn refresh.
      if (
        generation === (this.generations.get(params.appCacheKey) ?? 0) &&
        clearGeneration === this.clearGeneration &&
        ("marketplaceLoadErrors" in response
          ? response.marketplaceLoadErrors.length === 0
          : !response.failure) &&
        (params.cacheable?.(response) ?? true)
      ) {
        this.entries.set(entryKey, {
          snapshot,
          expiresAtMs: this.nowMs() + CODEX_PLUGIN_METADATA_CACHE_TTL_MS,
        });
      }
      return snapshot;
    })();
    this.inFlight.set(entryKey, { appCacheKey: params.appCacheKey, promise });
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(entryKey)?.promise === promise) {
        this.inFlight.delete(entryKey);
      }
    }
  }

  invalidate(appCacheKey: string): void {
    this.generations.set(appCacheKey, (this.generations.get(appCacheKey) ?? 0) + 1);
    for (const [entryKey, entry] of this.entries) {
      if (entry.snapshot.appCacheKey === appCacheKey) {
        this.entries.delete(entryKey);
      }
    }
    for (const [entryKey, pending] of this.inFlight) {
      if (pending.appCacheKey === appCacheKey) {
        this.inFlight.delete(entryKey);
      }
    }
  }

  /** Clears snapshots and prevents late in-flight loads from repopulating them. */
  clear(): void {
    this.clearGeneration += 1;
    this.generations.clear();
    this.entries.clear();
    this.inFlight.clear();
  }
}

export const defaultCodexPluginMetadataCache = new CodexPluginMetadataCache();

function buildMetadataCacheEntryKey(
  appCacheKey: string,
  queryKind: CodexPluginMetadataQueryKind,
  requestParams?: CodexPluginMetadataRequestParams<CodexPluginMetadataQueryKind>,
  catalogScope?: string,
): string {
  if (requestParams && "searchTerm" in requestParams) {
    return JSON.stringify([appCacheKey, queryKind, catalogScope, requestParams]);
  }
  // Workspace roots, catalog kinds, and install suggestions each scope discovery.
  const names =
    queryKind === "installed"
      ? (requestParams as v2.PluginInstalledParams | undefined)?.installSuggestionPluginNames
      : (requestParams as v2.PluginListParams | undefined)?.marketplaceKinds;
  return JSON.stringify([
    appCacheKey,
    queryKind,
    requestParams?.cwds ?? [],
    Array.from(new Set(names ?? [])).toSorted(),
    ...(queryKind !== "installed" && catalogScope ? [catalogScope] : []),
  ]);
}
