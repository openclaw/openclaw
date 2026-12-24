import { sleepWithAbort } from "@openclaw/retry";
import { onCleanup } from "solid-js";
import {
  comparePluginCatalogEntries,
  usesPluginCatalogOrder,
} from "../../../../packages/plugin-package-contract/src/catalog-order.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createPageRequest, type PageReadResult } from "../../lib/page-request.ts";
import type {
  PluginCatalogItem,
  PluginDiscoveryCategory,
  PluginDiscoveryEntry,
  PluginDiscoveryResult,
} from "../../lib/plugins/index.ts";
import type { PluginDiscoverySelection } from "./discovery-selection.ts";
import { createOverviewPreviews } from "./plugin-overview-previews.ts";

export type PluginDiscoveryState = PluginDiscoverySelection & {
  result: PluginDiscoveryResult | null;
  readonly hasCurrentResult: boolean;
  error: string | null;
  remoteError: string | null;
  categories: readonly PluginDiscoveryCategory[];
  categoriesError: string | null;
  readonly continuablePreviews: readonly string[];
  featured: readonly PluginDiscoveryEntry[];
  trending: readonly PluginDiscoveryEntry[];
  loadMoreError: string | null;
  query: string;
  readonly reads: {
    browse: Promise<PageReadResult> | null;
    categories: Promise<PageReadResult> | null;
    more: Promise<PageReadResult> | null;
  };
};

const CATALOG_PAGE_SIZE = 100;

type CatalogPageArgs = readonly [
  client: GatewayBrowserClient,
  selection: PluginDiscoverySelection,
  query: string,
];

type CatalogPageLoad = PluginDiscoveryResult & {
  overview: boolean;
  selection: PluginDiscoverySelection & { query: string };
};

type PluginDiscoveryGateway = {
  inventory?: () => readonly PluginCatalogItem[] | undefined;
  getClient: () => GatewayBrowserClient | null;
  isConnected: () => boolean;
};

function rankedOverviewShelf(
  items: readonly PluginDiscoveryEntry[],
  membership: "featured" | "trending",
): PluginDiscoveryEntry[] {
  const rank = `${membership}Rank` as const;
  return items
    .filter((item) => item.catalog[membership])
    .toSorted(
      (left, right) =>
        (left.catalog[rank] ?? Number.MAX_SAFE_INTEGER) -
        (right.catalog[rank] ?? Number.MAX_SAFE_INTEGER),
    );
}

export function createPluginDiscovery(gateway: PluginDiscoveryGateway, onChange: () => void) {
  let overview: CatalogPageLoad | null = null;
  let previews: ReturnType<typeof createOverviewPreviews> | null = null;

  function retireOverview() {
    previews?.cancel();
    previews = null;
    overview = null;
  }
  let retryNotBefore = 0;
  function recordRetryFloor(page: PluginDiscoveryResult) {
    retryNotBefore = page.retryAfterMs ? performance.now() + page.retryAfterMs : 0;
  }
  let resultSelection: CatalogPageLoad["selection"] | null = null;
  let categoriesReady = false;
  let categoriesStarted = false;
  let committedQuery = "";
  let search: {
    timer: ReturnType<typeof setTimeout>;
    read: PromiseWithResolvers<PageReadResult>;
  } | null = null;
  const state: PluginDiscoveryState = {
    result: null,
    get hasCurrentResult() {
      return (
        state.result !== null &&
        resultSelection?.intent === state.intent &&
        resultSelection.category === state.category &&
        resultSelection.capabilities === state.capabilities &&
        resultSelection.query === state.query.trim()
      );
    },
    error: null,
    remoteError: null,
    categories: [],
    categoriesError: null,
    get continuablePreviews() {
      return previews?.continuableCategories ?? [];
    },
    featured: [],
    trending: [],
    loadMoreError: null,
    intent: "all",
    category: null,
    capabilities: undefined,
    query: "",
    get reads() {
      return {
        browse: search?.read.promise ?? browseTask.read,
        categories: categoriesTask.read,
        more: loadMoreTask.read,
      };
    },
  };
  const categoriesTask = createPageRequest(onChange, {
    task: ([client]: readonly [GatewayBrowserClient], { signal }) =>
      client.request<{ categories: PluginDiscoveryCategory[] }>(
        "plugins.catalog.categories",
        {},
        { signal },
      ),
    onComplete: ({ categories }) => {
      state.categories = categories;
      categoriesReady = true;
      state.categoriesError = null;
    },
    onError: (error) => {
      state.categoriesError = formatUiError(error);
    },
  });
  const browseTask = createPageRequest(onChange, {
    task: (
      [client, selection, query, manual]: readonly [...CatalogPageArgs, manual: boolean],
      { signal },
    ) => fetchAvailablePage({ client, ...selection, query, manual, signal }),
    onComplete: applyPage,
    onError: (error) => {
      state.error = formatUiError(error);
    },
  });
  const loadMoreTask = createPageRequest(onChange, {
    task: (
      [client, selection, query, cursor]: readonly [...CatalogPageArgs, cursor: string],
      { signal },
    ) => fetchAvailablePage({ client, ...selection, query, cursor, signal }),
    onComplete: (page) => {
      if (!state.result || state.result.nextCursor !== page.requestedCursor) {
        return;
      }
      recordRetryFloor(page);
      const entries = new Map(state.result.items.map((item) => [item.id, item]));
      for (const item of page.items) {
        entries.set(item.id, item);
      }
      const items = [...entries.values()];
      const incomplete =
        state.result.capabilityFilterIncomplete === "unavailable"
          ? "unavailable"
          : (page.capabilityFilterIncomplete ?? state.result.capabilityFilterIncomplete);
      state.result = {
        ...(page.nextCursor && page.remoteError ? { remoteError: page.remoteError } : {}),
        ...(incomplete ? { capabilityFilterIncomplete: incomplete } : {}),
        ...(page.manualContinuation ? { manualContinuation: true } : {}),
        items:
          !committedQuery && usesPluginCatalogOrder(state.intent, state.category)
            ? items.toSorted((left, right) =>
                comparePluginCatalogEntries(left, right, state.category),
              )
            : items,
        ...(page.nextCursor &&
        (page.nextCursor !== page.requestedCursor || page.manualContinuation || page.remoteError)
          ? { nextCursor: page.nextCursor }
          : {}),
      };
      state.loadMoreError = page.remoteError ?? null;
    },
    onError: (error) => {
      state.loadMoreError = formatUiError(error);
    },
  });
  function applyPage(page: CatalogPageLoad): void {
    if (
      page.overview &&
      !page.remoteError &&
      page !== overview &&
      page.categories?.some((category) => category.previewCursor)
    ) {
      const client = gateway.getClient();
      if (client) {
        previews = createOverviewPreviews({
          overview: page,
          inventory: () => gateway.inventory?.(),
          presented: () => resultSelection === page.selection && state.hasCurrentResult,
          load: (category, cursor, signal) =>
            fetchAvailablePage({ client, intent: "all", category, cursor, query: "", signal }),
          publish: (items) => {
            state.result = { items };
            onChange();
          },
        });
      }
    }
    state.result = {
      ...(page.nextCursor && page.remoteError ? { remoteError: page.remoteError } : {}),
      items: page.overview && previews ? previews.items : page.items,
      ...(page.capabilityFilterIncomplete
        ? { capabilityFilterIncomplete: page.capabilityFilterIncomplete }
        : {}),
      ...(page.manualContinuation ? { manualContinuation: true } : {}),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
    resultSelection = page.selection;
    recordRetryFloor(page);
    state.remoteError = page.nextCursor ? null : (page.remoteError ?? null);
    state.loadMoreError = page.nextCursor ? (page.remoteError ?? null) : null;
    if (page.overview) {
      overview = page.remoteError ? null : page;
      if (page.categories) {
        categoriesTask.reset();
        state.categories = page.categories;
        categoriesReady = true;
        state.categoriesError = null;
      }
      state.featured = rankedOverviewShelf(page.items, "featured");
      state.trending = rankedOverviewShelf(page.items, "trending");
      previews?.fill();
    }
  }

  async function fetchAvailablePage(
    params: PluginDiscoverySelection & {
      client: GatewayBrowserClient;
      query: string;
      manual?: boolean;
      cursor?: string;
      signal: AbortSignal;
    },
  ): Promise<CatalogPageLoad & { requestedCursor?: string }> {
    if (state.hasCurrentResult) {
      const deadline = retryNotBefore;
      for (let ms = deadline - performance.now(); ms > 0; ms = deadline - performance.now()) {
        await sleepWithAbort(Math.ceil(ms), params.signal);
      }
      params.signal.throwIfAborted();
    }
    const groupedOverview = !params.cursor && isGroupedOverview(params, params.query);
    const { nextCursor, ...page } = await params.client.request<PluginDiscoveryResult>(
      "plugins.catalog.browse",
      {
        intent: params.intent,
        ...(params.category ? { category: params.category } : {}),
        ...(params.query ? { query: params.query } : {}),
        ...(params.capabilities ? { capabilities: params.capabilities } : {}),
        ...(params.manual ? { searchSource: "openclaw-control-ui" } : {}),
        ...(params.cursor ? { cursor: params.cursor } : {}),
        pageSize: CATALOG_PAGE_SIZE,
      },
      { signal: params.signal },
    );
    const items =
      !params.query && usesPluginCatalogOrder(params.intent, params.category)
        ? page.items.toSorted((left, right) =>
            comparePluginCatalogEntries(left, right, params.category),
          )
        : page.items;
    return {
      ...page,
      items,
      overview: groupedOverview,
      selection: {
        intent: params.intent,
        category: params.category,
        capabilities: params.capabilities,
        query: params.query,
      },
      ...(nextCursor && !params.query ? { nextCursor } : {}),
      ...(params.cursor ? { requestedCursor: params.cursor } : {}),
    };
  }

  function isGroupedOverview(
    selection: PluginDiscoverySelection = state,
    query = committedQuery,
  ): boolean {
    return (
      selection.intent === "all" && selection.category === null && !selection.capabilities && !query
    );
  }

  function disconnect(): void {
    retireOverview();
    browseTask.reset();
    categoriesStarted = false;
    categoriesTask.reset();
    cancelSearch();
    loadMoreTask.reset();
  }

  function cancelSearch() {
    if (search) {
      clearTimeout(search.timer);
      search.read.resolve(null);
      search = null;
    }
  }

  async function loadSelection(manual = false): Promise<void> {
    const client = gateway.getClient();
    if (!client || !gateway.isConnected()) {
      return;
    }
    state.error = null;
    state.remoteError = null;
    state.loadMoreError = null;
    loadMoreTask.reset();
    if (isGroupedOverview() && overview) {
      browseTask.reset();
      applyPage(overview);
      onChange();
      return;
    }
    await browseTask.run([client, currentSelection(), committedQuery, manual]);
  }

  function currentSelection(): PluginDiscoverySelection {
    const { intent, category, capabilities } = state;
    return { intent, category, capabilities };
  }

  function setSelection(selection: PluginDiscoverySelection): boolean {
    if (
      state.intent === selection.intent &&
      state.category === selection.category &&
      state.capabilities === selection.capabilities
    ) {
      return false;
    }
    state.intent = selection.intent;
    state.category = selection.category;
    state.capabilities = selection.capabilities;
    return true;
  }

  onCleanup(cancelSearch);
  onCleanup(() => {
    retireOverview();
    categoriesTask.cancel();
    browseTask.cancel();
    loadMoreTask.cancel();
  });
  return {
    read: (): Readonly<typeof state> => state,
    findEntry(id: string): PluginDiscoveryEntry | undefined {
      const matches = (entry: PluginDiscoveryEntry) => entry.id === id;
      return (
        state.result?.items.find(matches) ??
        state.featured.find(matches) ??
        state.trending.find(matches)
      );
    },
    invalidate(): void {
      disconnect();
      committedQuery = state.query.trim();
      state.result = null;
      resultSelection = null;
      state.categories = [];
      categoriesReady = false;
      state.categoriesError = null;
      state.error = null;
      state.remoteError = null;
      state.featured = [];
      state.trending = [];
      state.loadMoreError = null;
    },
    disconnect,
    inventoryChanged: () => previews?.fill(),
    async refresh(): Promise<void> {
      retireOverview();
      await loadSelection();
    },
    async loadMore(): Promise<void> {
      const client = gateway.getClient();
      const cursor = state.result?.nextCursor;
      if (
        !client ||
        !gateway.isConnected() ||
        !state.hasCurrentResult ||
        browseTask.pending ||
        loadMoreTask.pending ||
        !cursor ||
        committedQuery ||
        isGroupedOverview()
      ) {
        return;
      }
      state.loadMoreError = null;
      await loadMoreTask.run([client, currentSelection(), committedQuery, cursor]);
    },
    async ensureCategories(retry = false): Promise<void> {
      const client = gateway.getClient();
      if (
        !client ||
        !gateway.isConnected() ||
        categoriesReady ||
        (categoriesStarted && (categoriesTask.pending || !retry))
      ) {
        return;
      }
      state.categoriesError = null;
      categoriesStarted = true;
      await categoriesTask.run([client]);
    },
    setSelection,
    async select(selection: PluginDiscoverySelection): Promise<void> {
      if (setSelection(selection)) {
        await loadSelection();
      }
    },
    updateQuery(query: string): void {
      const previousQuery = state.query.trim();
      const nextQuery = query.trim();
      const official = state.intent === "official";
      const filtered = official || Boolean(state.capabilities);
      const resetFilters =
        Boolean(nextQuery) &&
        ((state.intent !== "all" && !official) || (!filtered && state.category !== null));
      state.query = query;
      if (nextQuery) {
        if (!official) {
          state.intent = "all";
        }
        if (!filtered) {
          state.category = null;
        }
      }
      cancelSearch();
      if (
        nextQuery === committedQuery &&
        !resetFilters &&
        (nextQuery === previousQuery ||
          (resultSelection?.intent === state.intent &&
            resultSelection.category === state.category &&
            resultSelection.capabilities === state.capabilities))
      ) {
        onChange();
        return;
      }
      if (!nextQuery) {
        committedQuery = "";
        void loadSelection();
        onChange();
        return;
      }
      const read = Promise.withResolvers<PageReadResult>();
      const timer = setTimeout(() => {
        search = null;
        const manual = nextQuery !== committedQuery && nextQuery.length >= 2;
        committedQuery = nextQuery;
        void loadSelection(manual);
        read.resolve(browseTask.read);
      }, 250);
      search = { timer, read };
      onChange();
    },
  };
}
