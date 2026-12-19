import type { CodexAppServerRequestParams, v2 } from "./protocol.js";

// Matches the sibling app-inventory cache window: upstream refreshes its remote
// catalog in the background, so settled negatives must expire rather than deny
// a configured plugin for the whole process lifetime. The window is measured on
// elapsed time (performance.now) because the cache is process-local and the
// TTL should track real freshness, not the host wall clock.
const CODEX_PLUGIN_METADATA_CACHE_TTL_MS = 60 * 60 * 1_000;

const metadataMethods = {
  "curated-global": "plugin/list",
  installed: "plugin/installed",
  search: "plugin/search",
} as const;

type CodexPluginMetadataQueryKind = keyof typeof metadataMethods;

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

type CachedCodexPluginMetadataEntry = {
  appCacheKey: string;
  response: CodexPluginMetadataResponse<CodexPluginMetadataQueryKind>;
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
  promise: Promise<CodexPluginMetadataResponse<CodexPluginMetadataQueryKind>>;
};

export class CodexPluginMetadataCache {
  private readonly entries = new Map<string, CachedCodexPluginMetadataEntry>();
  private readonly inFlight = new Map<string, InFlightCodexPluginMetadataLoad>();

  read<QueryKind extends CodexPluginMetadataQueryKind>(
    appCacheKey: string,
    queryKind: QueryKind,
    requestParams?: CodexPluginMetadataRequestParams<QueryKind>,
    catalogScope?: string,
  ): CodexPluginMetadataResponse<QueryKind> | undefined {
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
    if (entry.expiresAtMs <= performance.now()) {
      this.entries.delete(entryKey);
      return undefined;
    }
    // The entry key binds the runtime, query kind, and installed request scope.
    return entry.response as CodexPluginMetadataResponse<QueryKind>;
  }

  /** Returns a fresh snapshot or coalesces one catalog or installed-plugin request. */
  async load<QueryKind extends CodexPluginMetadataQueryKind>(
    params: LoadCodexPluginMetadataParams<QueryKind>,
  ): Promise<CodexPluginMetadataResponse<QueryKind>> {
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
      return (await pending.promise) as CodexPluginMetadataResponse<QueryKind>;
    }

    const promise = (async () => {
      const response = await params.request(
        metadataMethods[params.queryKind],
        params.requestParams,
      );
      if (
        ("marketplaceLoadErrors" in response
          ? response.marketplaceLoadErrors.length === 0
          : !response.failure) &&
        (params.cacheable?.(response) ?? true)
      ) {
        this.entries.set(entryKey, {
          appCacheKey: params.appCacheKey,
          response,
          expiresAtMs: performance.now() + CODEX_PLUGIN_METADATA_CACHE_TTL_MS,
        });
      }
      return response;
    })();
    this.inFlight.set(entryKey, { appCacheKey: params.appCacheKey, promise });
    try {
      return await promise;
    } finally {
      this.inFlight.delete(entryKey);
    }
  }

  invalidate(appCacheKey: string): void {
    for (const cache of [this.entries, this.inFlight]) {
      for (const [entryKey, entry] of cache) {
        if (entry.appCacheKey === appCacheKey) {
          cache.delete(entryKey);
        }
      }
    }
  }

  clear(): void {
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
