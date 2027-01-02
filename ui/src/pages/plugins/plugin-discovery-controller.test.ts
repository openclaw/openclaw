// @vitest-environment node
import { setImmediate } from "node:timers/promises";
import { createRoot } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import type {
  PluginCatalogItem,
  PluginDiscoveryEntry,
  PluginDiscoveryResult,
} from "../../lib/plugins/index.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../test-helpers/gateway-client.ts";
import { pluginDiscoverySelectionFromSearch } from "./discovery-selection.ts";
import { createPluginDiscovery } from "./plugin-discovery.ts";

function entry(
  index: number,
  catalog: Partial<PluginDiscoveryEntry["catalog"]> = {},
): PluginDiscoveryEntry {
  return {
    id: `plugin-${index}`,
    catalog: {
      name: `Plugin ${index}`,
      summary: `Plugin ${index} summary`,
      family: "code-plugin",
      official: false,
      categories: [],
      ...catalog,
    },
    local: {
      present: true,
      installed: false,
      enabled: false,
      state: "not-installed",
      action: "install",
    },
  };
}

function setup(
  responses: Array<PluginDiscoveryResult | Promise<PluginDiscoveryResult>>,
  responder?: (method: string, params: unknown) => Promise<unknown>,
  inventory?: () => PluginCatalogItem[],
) {
  const request = createGatewayRequestMock(async (method, params) => {
    if (responder) {
      return responder(method, params);
    }
    if (method !== "plugins.catalog.browse") {
      throw new Error(`unexpected method: ${method}`);
    }
    const response = responses.shift();
    if (!response) {
      throw new Error("unexpected catalog request");
    }
    return response;
  });
  const client = createTestGatewayClient(request);
  let discovery!: ReturnType<typeof createPluginDiscovery>;
  const dispose = createRoot((stop) => {
    discovery = createPluginDiscovery(
      { getClient: () => client, isConnected: () => true, inventory },
      () => {},
    );
    return stop;
  });
  onTestFinished(dispose);
  return { discovery, request, dispose, read: discovery.read };
}

async function settleQuery(
  discovery: ReturnType<typeof createPluginDiscovery>,
  query: string,
  delay = 250,
) {
  discovery.updateQuery(query);
  await vi.advanceTimersByTimeAsync(delay);
}

afterEach(() => {
  vi.useRealTimers();
});

it("settles empty categories, deduplicates warm loads, and retries errors explicitly", async () => {
  let fail = true;
  const { discovery, request, read } = setup([], async () => {
    if (fail) {
      throw new Error("Categories unavailable");
    }
    return { categories: [] };
  });
  await discovery.ensureCategories();
  expect(read().categoriesError).toContain("Categories unavailable");
  await discovery.ensureCategories();
  expect(request).toHaveBeenCalledOnce();
  fail = false;
  await discovery.ensureCategories(true);
  expect(read().categoriesError).toBeNull();
  await discovery.ensureCategories();
  expect(request).toHaveBeenCalledTimes(2);
});

it("uses overview categories when they arrive first without accepting a late category reply", async () => {
  const pending = createDeferred<{ categories: never[] }>();
  const categories = [
    { slug: "memory", label: "Memory", description: "Memory", icon: "brain", order: 0 },
  ];
  const { discovery, read } = setup([], async (method) =>
    method === "plugins.catalog.categories" ? pending.promise : { items: [], categories },
  );
  const loading = discovery.ensureCategories();
  await discovery.refresh();
  expect(read().categories).toEqual(categories);
  pending.resolve({ categories: [] });
  await loading;
  expect(read().categories).toEqual(categories);
});

it("discards category navigation and late responses across connection invalidation", async () => {
  const pending = createDeferred<{
    categories: { slug: string; label: string; description: string; icon: string; order: number }[];
  }>();
  const { discovery, read } = setup([], async () => pending.promise);
  const loading = discovery.ensureCategories();
  discovery.invalidate();
  pending.resolve({
    categories: [{ slug: "old", label: "Old", description: "Old", icon: "brain", order: 0 }],
  });
  await loading;
  expect(read().categories).toEqual([]);
});

it("cancels pending reads and the search debounce when its owner is disposed", async () => {
  vi.useFakeTimers();
  const pending = createDeferred<PluginDiscoveryResult>();
  const { discovery, request, dispose, read } = setup([{ items: [entry(1)] }, pending.promise]);
  await discovery.refresh();

  const loading = discovery.refresh();
  const signal = request.mock.lastCall?.[2]?.signal;
  const browseRead = discovery.read().reads.browse;
  discovery.updateQuery("memory");
  const debounceRead = discovery.read().reads.browse;
  dispose();
  await expect(Promise.all([browseRead, debounceRead])).resolves.toEqual([null, null]);
  expect(signal?.aborted).toBe(true);
  pending.resolve({ items: [entry(2)] });
  await loading;
  await vi.advanceTimersByTimeAsync(250);
  expect(request).toHaveBeenCalledTimes(2);
  expect(read().result?.items).toEqual([entry(1)]);
});

it("populates the grouped home page and keeps it visible during a refresh", async () => {
  const featured = entry(1, {
    featured: true,
    trending: true,
    trendingRank: 1,
    official: true,
    downloads: 10_000,
  });
  const trending = entry(2, { trending: true, trendingRank: 0, downloads: 100 });
  const category = entry(3, { categories: ["memory"] });
  const categories = [
    { slug: "memory", label: "Memory", description: "Memory", icon: "database", order: 0 },
  ];
  const refresh = createDeferred<PluginDiscoveryResult>();
  const { discovery, request, read } = setup([
    { items: [featured, trending, category], categories },
    refresh.promise,
  ]);

  await discovery.refresh();

  expect(read().categories).toEqual(categories);
  expect(read().featured.map((item) => item.id)).toEqual([featured.id]);
  expect(read().trending).toEqual([trending, featured]);
  expect(read().result?.items[0]).toEqual(featured);
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith(
    "plugins.catalog.browse",
    { intent: "all", pageSize: 100 },
    expect.anything(),
  );

  const loading = discovery.refresh();
  expect(read().featured).toEqual([featured]);
  expect(read().trending).toEqual([trending, featured]);
  refresh.resolve({ items: [category], categories });
  await loading;
  expect(read().result?.items).toEqual([category]);
  expect(read().featured).toEqual([]);
  expect(read().trending).toEqual([]);
});

it("continues only sparse shelves without blocking the overview or replacing a foreground category", async () => {
  const category = (slug: string, order: number) => ({
    slug,
    label: slug,
    description: slug,
    icon: "package",
    order,
    previewCursor: slug + "-more",
  });
  const disabled = entry(0, { categories: ["models"] });
  disabled.local = { ...disabled.local, installed: true, state: "disabled", action: "manage" };
  const healthy = Array.from({ length: 8 }, (_, index) =>
    entry(index + 1, { categories: ["tools"] }),
  );
  healthy[0]!.catalog.categoryRanks = { tools: 0 };
  healthy[0]!.local = { ...disabled.local };
  const extra = entry(9, { categories: ["models"], featured: true });
  const reserve = Array.from({ length: 9 }, (_, index) =>
    entry(10 + index, { categories: ["models"] }),
  );
  const later = createDeferred<PluginDiscoveryResult>();
  const { discovery, request, read } = setup([
    { items: [disabled, ...healthy], categories: [category("models", 0), category("tools", 1)] },
    later.promise,
    { items: healthy },
  ]);
  await discovery.refresh();
  expect(read().result?.items).toHaveLength(9);
  expect(request.mock.calls.map((call) => call[1])).toEqual([
    { intent: "all", pageSize: 100 },
    { intent: "all", category: "models", cursor: "models-more", pageSize: 100 },
  ]);
  await discovery.select({ intent: "all", category: "tools" });
  later.resolve({ items: [extra, ...reserve] });
  await setImmediate();
  expect(read().result?.items).toEqual(healthy);
  await discovery.select({ intent: "all", category: null });
  expect(read().result?.items).toEqual(expect.arrayContaining([extra, ...reserve]));
  expect(read().featured).toEqual([]);
  expect(request).toHaveBeenCalledTimes(3);
});

it("uses fresh inventory to refill a shelf and ignores an old continuation after refresh", async () => {
  const items = Array.from({ length: 8 }, (_, index) => entry(index, { categories: ["memory"] }));
  const categories = [
    {
      slug: "memory",
      label: "Memory",
      description: "Memory",
      icon: "package",
      order: 0,
      previewCursor: "more",
    },
  ];
  const inventory: PluginCatalogItem[] = [];
  const stale = createDeferred<PluginDiscoveryResult>();
  const { discovery, request, read } = setup(
    [
      { items, categories },
      stale.promise,
      { items, categories },
      { items: [], nextCursor: "page-2" },
      { items: [], nextCursor: "page-3" },
      { items: [], nextCursor: "page-4" },
    ],
    undefined,
    () => inventory,
  );
  await discovery.refresh();
  expect(request).toHaveBeenCalledOnce();
  inventory.push({
    id: "installed",
    name: "Installed",
    catalogId: items[0]!.id,
    kind: ["tool"],
    origin: "global",
    installed: true,
    enabled: false,
    state: "disabled",
  });
  discovery.inventoryChanged();
  expect(request).toHaveBeenCalledTimes(2);
  const signal = request.mock.lastCall?.[2]?.signal;
  await discovery.refresh();
  expect(signal?.aborted).toBe(true);
  stale.resolve({ items: [entry(99, { categories: ["memory"] })] });
  await setImmediate();
  discovery.inventoryChanged();
  expect(request).toHaveBeenCalledTimes(6);
  expect(read().result?.items).toEqual(items);
  expect(read().error).toBeNull();
  expect(read().remoteError).toBeNull();
});

it("counts only settled manual searches across refresh, filters and connection invalidation", async () => {
  vi.useFakeTimers();
  const { discovery, request, read } = setup([], async () => ({
    items: [entry(1)],
    nextCursor: "unsupported-search-page",
  }));
  await discovery.select({ intent: "trending", category: null });
  request.mockClear();
  discovery.updateQuery("m");
  expect(read().intent).toBe("all");
  await vi.advanceTimersByTimeAsync(250);
  expect(request.mock.lastCall?.[1]).not.toHaveProperty("searchSource");
  request.mockClear();

  await settleQuery(discovery, "mem", 200);
  await settleQuery(discovery, "memory", 249);
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.lastCall?.[1]).toEqual({
    intent: "all",
    query: "memory",
    pageSize: 100,
    searchSource: "openclaw-control-ui",
  });
  expect(read().result).toEqual({ items: [entry(1)] });

  for (const query of ["memory ", " memory", "memory"]) {
    request.mockClear();
    discovery.updateQuery(query);
    await vi.advanceTimersByTimeAsync(250);
    expect(request).not.toHaveBeenCalled();
    expect(read().result?.items).toEqual([entry(1)]);
  }

  request.mockClear();
  await discovery.refresh();
  await discovery.select({ intent: "all", category: "memory" });
  await vi.advanceTimersByTimeAsync(0);
  await discovery.select({ intent: "trending", category: null });
  await vi.advanceTimersByTimeAsync(0);
  await settleQuery(discovery, "");
  for (const [, params] of request.mock.calls) {
    expect(params).not.toHaveProperty("searchSource");
  }

  request.mockClear();
  discovery.updateQuery("calendar");
  discovery.invalidate();
  await vi.advanceTimersByTimeAsync(250);
  expect(request).not.toHaveBeenCalled();
  await discovery.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.lastCall?.[1]).toEqual({ intent: "all", query: "calendar", pageSize: 100 });
  request.mockClear();
  discovery.updateQuery("notion");
  discovery.disconnect();
  await vi.advanceTimersByTimeAsync(250);
  expect(request).not.toHaveBeenCalled();
});

it("keeps the Official filter and its category while searching", async () => {
  vi.useFakeTimers();
  const { discovery, request, read } = setup([], async () => ({ items: [entry(1)] }));
  await discovery.select({ intent: "official", category: "web", capabilities: "web-fetch" });
  request.mockClear();

  await settleQuery(discovery, "reader");

  expect(read()).toMatchObject({ intent: "official", category: "web", capabilities: "web-fetch" });
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "plugins.catalog.browse",
    {
      intent: "official",
      category: "web",
      capabilities: "web-fetch",
      query: "reader",
      pageSize: 100,
      searchSource: "openclaw-control-ui",
    },
    expect.anything(),
  );

  await discovery.select({ intent: "official", category: "web" });
  request.mockClear();
  await settleQuery(discovery, "readers");
  expect(read()).toMatchObject({ intent: "official", category: "web" });
  expect(request.mock.lastCall?.[1]).toMatchObject({ intent: "official", category: "web" });
});

it("restores the loaded overview immediately when clearing search and retires late results", async () => {
  vi.useFakeTimers();
  const overview = entry(1, { featured: true, trending: true });
  const lateSearch = createDeferred<PluginDiscoveryResult>();
  const { discovery, request, read } = setup([
    { items: [overview] },
    { items: [entry(2)] },
    lateSearch.promise,
  ]);
  await discovery.refresh();
  await settleQuery(discovery, "test");
  expect(read().featured).toEqual([overview]);
  expect(read().trending).toEqual([overview]);
  await settleQuery(discovery, "memory");
  discovery.updateQuery("");

  expect(read().result?.items).toEqual([overview]);
  lateSearch.resolve({ items: [entry(3)] });
  await vi.advanceTimersByTimeAsync(250);
  expect(read().result?.items).toEqual([overview]);
  expect(read().featured).toEqual([overview]);
  expect(read().trending).toEqual([overview]);
  expect(request).toHaveBeenCalledTimes(3);
});

it.each(["category", "featured"] as const)(
  "restores All when clearing a search before debounce from %s",
  async (filter) => {
    vi.useFakeTimers();
    const { discovery, request, read } = setup([{ items: [entry(2)] }, { items: [entry(1)] }]);
    if (filter === "category") {
      await discovery.select({ intent: "all", category: "memory" });
    } else {
      await discovery.select({ intent: filter, category: null });
    }
    discovery.updateQuery("test");
    await settleQuery(discovery, "");

    expect(read().intent).toBe("all");
    expect(read().category).toBeNull();
    expect(read().result?.items).toEqual([entry(1)]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.lastCall?.[1]).toEqual({ intent: "all", pageSize: 100 });
  },
);

it.each(["refresh", "disconnect", "invalidate"] as const)(
  "reloads overview installation facts after %s while searching",
  async (boundary) => {
    vi.useFakeTimers();
    const available = entry(1, { featured: true, trending: true });
    const installed: PluginDiscoveryEntry = {
      ...available,
      local: {
        ...available.local,
        installed: true,
        enabled: true,
        state: "enabled",
        action: "manage",
      },
    };
    const search = { items: [entry(2)] };
    const freshOverview = createDeferred<PluginDiscoveryResult>();
    const { discovery, request, read } = setup([
      { items: [available] },
      search,
      ...(boundary === "refresh" ? [search] : []),
      freshOverview.promise,
    ]);
    await discovery.refresh();
    await settleQuery(discovery, "memory");

    await discovery[boundary]();
    request.mockClear();
    discovery.updateQuery("");

    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.lastCall?.[1]).toEqual({ intent: "all", pageSize: 100 });
    freshOverview.resolve({ items: [installed] });
    await vi.advanceTimersByTimeAsync(0);
    expect(read().result?.items).toEqual([installed]);
    expect(read().featured).toEqual([installed]);
    expect(read().trending).toEqual([installed]);
  },
);

it("retries a degraded overview when returning from search", async () => {
  vi.useFakeTimers();
  const incomplete = entry(1);
  const recovered = entry(2);
  const recovery = createDeferred<PluginDiscoveryResult>();
  const { discovery, request, read } = setup([
    { items: [incomplete], remoteError: "Catalog unavailable" },
    { items: [entry(3)] },
    recovery.promise,
  ]);
  await discovery.refresh();
  expect(read().remoteError).toBe("Catalog unavailable");
  await settleQuery(discovery, "memory");
  request.mockClear();
  discovery.updateQuery("");

  expect(request).toHaveBeenCalledOnce();
  recovery.resolve({ items: [incomplete, recovered] });
  await vi.advanceTimersByTimeAsync(0);
  expect(read().result?.items).toEqual([incomplete, recovered]);
  expect(read().remoteError).toBeNull();
});

it("keeps capability and category filters when searching", async () => {
  vi.useFakeTimers();
  const { discovery, request } = setup([{ items: [] }, { items: [entry(1)] }]);
  await discovery.select({ intent: "all", category: "web", capabilities: "web-search" });
  await settleQuery(discovery, "pages");
  expect(request.mock.lastCall?.[1]).toEqual({
    intent: "all",
    category: "web",
    capabilities: "web-search",
    query: "pages",
    searchSource: "openclaw-control-ui",
    pageSize: 100,
  });
});

it("keeps Official category pins ahead of downloads across pages", async () => {
  const pin = entry(1, { official: true, categoryRanks: { web: 0 }, downloads: 1 });
  const popular = entry(2, { official: true, downloads: 100 });
  const more = entry(3, { official: true, downloads: 200 });
  const { discovery, read, request } = setup([
    { items: [popular, pin], nextCursor: "curated-next" },
    { items: [more] },
  ]);
  await discovery.select({ intent: "official", category: "web" });
  expect(read().result?.items).toEqual([pin, popular]);
  await discovery.loadMore();
  expect(request.mock.lastCall?.[1]).toMatchObject({
    intent: "official",
    category: "web",
    cursor: "curated-next",
  });
  expect(read().result?.items).toEqual([pin, more, popular]);
});

it("loads bounded pages only on expansion and preserves category pin ordering", async () => {
  const pinned = entry(1, { categoryRanks: { tools: 0 } });
  const popular = entry(2, { downloads: 100 });
  const official = entry(0, { official: true, downloads: 10 });
  const promoted = entry(100, { official: true, downloads: 10_000 });
  const firstPage = [
    official,
    pinned,
    popular,
    ...Array.from({ length: 97 }, (_, i) => entry(i + 3)),
  ];
  const { discovery, request, read } = setup([
    { items: firstPage, nextCursor: "catalog-page-2" },
    { items: [promoted] },
  ]);
  const selection = pluginDiscoverySelectionFromSearch(
    "?category=tools&capabilities=web-fetch,unknown,web-fetch,tools",
  );
  await discovery.select(selection);
  expect(read().result?.items).toHaveLength(100);
  expect(read().result?.items.slice(0, 3)).toEqual([pinned, official, popular]);
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "plugins.catalog.browse",
    { intent: "all", category: "tools", capabilities: "tools,web-fetch", pageSize: 100 },
    expect.anything(),
  );
  await discovery.loadMore();
  expect(read().result?.items).toHaveLength(101);
  expect(read().result?.items.slice(0, 4)).toEqual([pinned, promoted, official, popular]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(
    "plugins.catalog.browse",
    {
      intent: "all",
      category: "tools",
      capabilities: "tools,web-fetch",
      cursor: "catalog-page-2",
      pageSize: 100,
    },
    expect.anything(),
  );
});

it.each(["continue", "refresh", "cancel"] as const)(
  "honors the registry retry delay for %s",
  async (action) => {
    vi.useFakeTimers();
    const { discovery, request } = setup([
      {
        items: [],
        nextCursor: "unfinished",
        manualContinuation: true,
        remoteError: "Limited",
        capabilityFilterIncomplete: "unavailable",
        retryAfterMs: 9000,
      },
      { items: [entry(1)] },
    ]);
    await discovery.select({ intent: "all", category: "web", capabilities: "web-fetch" });
    await vi.advanceTimersByTimeAsync(4000);
    const retry = action === "refresh" ? discovery.refresh() : discovery.loadMore();
    await vi.advanceTimersByTimeAsync(4999);
    expect(request).toHaveBeenCalledTimes(1);
    if (action === "cancel") {
      discovery.disconnect();
    }
    await vi.advanceTimersByTimeAsync(1);
    await retry;
    expect(request).toHaveBeenCalledTimes(action === "cancel" ? 1 : 2);
    if (action !== "cancel") {
      expect(request.mock.lastCall?.[1]).toEqual({
        intent: "all",
        category: "web",
        capabilities: "web-fetch",
        pageSize: 100,
        ...(action === "continue" ? { cursor: "unfinished" } : {}),
      });
    }
  },
);

it("can continue an empty filtered window before and after results arrive", async () => {
  const { discovery, read } = setup([
    {
      items: [entry(1)],
      nextCursor: "a",
      manualContinuation: true,
      capabilityFilterIncomplete: "unsupported",
    },
    { items: [], nextCursor: "a", manualContinuation: true },
    { items: [entry(1)], nextCursor: "b" },
    {
      items: [],
      nextCursor: "c",
      manualContinuation: true,
      capabilityFilterIncomplete: "unavailable",
    },
    { items: [entry(2)] },
  ]);
  await discovery.select({ intent: "all", category: "web", capabilities: "web-fetch" });
  expect(read().result?.manualContinuation).toBe(true);
  await discovery.loadMore();
  expect(read().result).toMatchObject({
    items: [entry(1)],
    nextCursor: "a",
    manualContinuation: true,
  });
  await discovery.loadMore();
  expect(read().result?.manualContinuation).toBeUndefined();
  await discovery.loadMore();
  expect(read().result?.manualContinuation).toBe(true);
  expect(read().result?.items).toEqual([entry(1)]);
  await discovery.loadMore();
  expect(read().result).toEqual({
    items: [entry(1), entry(2)],
    capabilityFilterIncomplete: "unavailable",
  });
});

it("replaces a first-page local placeholder with later published Media metadata", async () => {
  const placeholder = entry(1, { family: undefined, categories: ["models", "media"] });
  const published = entry(1, {
    categories: ["models", "media"],
    author: "openclaw",
    official: true,
    downloads: 10_000,
  });
  const { discovery, read } = setup([
    { items: [placeholder], nextCursor: "catalog-page-2" },
    { items: [published] },
  ]);
  await discovery.select({ intent: "all", category: "media" });
  await discovery.loadMore();
  expect(read().result?.items).toEqual([published]);
});

it("preserves category navigation when a filtered view reconnects", async () => {
  const categories = [
    {
      slug: "channels",
      label: "Channels",
      description: "Channels",
      icon: "message-circle",
      order: 0,
    },
  ];
  const { discovery, read } = setup([], async (method) =>
    method === "plugins.catalog.categories" ? { categories } : { items: [entry(1)], categories },
  );

  await discovery.refresh();
  await discovery.select({ intent: "all", category: "channels" });
  discovery.invalidate();
  expect(read().categories).toEqual([]);
  await discovery.ensureCategories();
  await discovery.refresh();

  expect(read().categories).toEqual(categories);
});
