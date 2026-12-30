/* @vitest-environment jsdom */
import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  SessionCatalog,
  SessionCatalogProfileRelation,
} from "../../../packages/gateway-protocol/src/index.ts";
import { createDeferred } from "../../../test/helpers/promise.js";
import { makeBootRecord } from "../app/bootstrap.test-support.ts";
import type { ApplicationGatewaySnapshot } from "../app/context.ts";
import {
  catalogPage,
  createGatewayHarness,
  createSessions,
  mountSidebar,
} from "../test-helpers/app-sidebar.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../test-helpers/gateway-client.ts";
import "../test-helpers/app-sidebar-suite.ts";
import { settleLitElement } from "../test-helpers/lit-settle.ts";
import {
  refreshSessionCatalogsLive,
  SessionCatalogLiveState,
} from "./app-sidebar-session-catalog-live.ts";
import { storeSidebarSessionOwnerFilter } from "./app-sidebar-session-types.ts";
import "./app-sidebar.tsx";
import { loadMoreSessionCatalog } from "./session-data-catalog.ts";
import type { SessionCatalogDataOwner } from "./session-data-catalog.ts";

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => vi.useRealTimers());

function catalogFixture(ids: string[], nextCursor?: string) {
  return catalogPage(
    ids.map((threadId) => ({ threadId, name: threadId })),
    nextCursor,
  );
}

function fresh(ids: string[], nextCursor?: string) {
  const result = catalogFixture(ids, nextCursor);
  result.catalogs[0]!.requiresFreshList = true;
  return result;
}

function expectRows(owner: SessionCatalogDataOwner, ids: string[]) {
  expect(owner.sessionCatalogs[0]?.hosts[0]?.sessions.map((row) => row.threadId)).toEqual(ids);
}

function freshHosts(
  ...hosts: Array<{
    id: string;
    rows: string[];
    cursor?: string;
    pending?: boolean;
  }>
) {
  const page = fresh([]);
  page.catalogs[0]!.hosts = hosts.map(({ id, rows, cursor, pending }) =>
    Object.assign(fresh(rows, cursor).catalogs[0]!.hosts[0]!, {
      hostId: id,
      label: id,
      ...(pending ? { pending } : {}),
    }),
  );
  return page;
}

async function mountTab(
  request: ReturnType<typeof createGatewayRequestMock>,
  selfUser?: ApplicationGatewaySnapshot["selfUser"],
  startup?: "remembered" | "pending",
) {
  const gateway = createGatewayHarness(createTestGatewayClient(request));
  gateway.publish({
    selfUser,
    hello: {
      auth: { role: "operator", scopes: ["operator.read"] },
      features: {
        methods: ["sessions.catalog.list"],
        events: ["sessions.catalog.changed", "sessions.catalog.host"],
      },
    } as ApplicationGatewaySnapshot["hello"],
  });
  if (startup) {
    const recoveryScope = gateway.gateway.snapshot.client!.recoveryScope!;
    const hello = gateway.gateway.snapshot.hello!;
    gateway.publish({
      hello: {
        ...hello,
        auth: { ...hello.auth!, recoveryScope },
        policy: { ...hello.policy, hasMultipleSessionSharingIdentities: startup === "remembered" },
      },
    });
  }
  if (startup === "remembered") {
    const recoveryScope = gateway.gateway.snapshot.client!.recoveryScope!;
    const { gatewayUrl } = gateway.gateway.connection;
    const scope = gatewayCredentialScope(gatewayUrl);
    localStorage.setItem(
      `openclaw.control.bootRecord.v1:${scope}`,
      JSON.stringify(makeBootRecord(scope, { recoveryScope, profileId: "reader" })),
    );
    storeSidebarSessionOwnerFilter(gatewayUrl, "reader", { ownerId: "reader", involvingMe: false });
  }
  const { sidebar } = await mountSidebar(
    gateway.gateway,
    createSessions("main", ["agent:main:main"]),
  );
  sidebar.connected = true;
  await settleLitElement(sidebar);
  await vi.advanceTimersByTimeAsync(0);
  return { owner: sidebar.sessionData, gateway, sidebar };
}

function sharedPage(threadId: string, cursor?: string) {
  const page = catalogPage([{ threadId, name: threadId }], cursor, "beam");
  page.catalogs[0]!.shareRoute = {
    kind: "thread-id-prefix",
    routeSegment: "beam",
    hostId: "gateway:local",
    identifierAlphabet: "lowercase-hex",
    fullLength: 32,
    minPrefixLength: 12,
    lookup: "catalog-list-search-by-thread-id-prefix",
    ambiguity: "multiple-results-or-next-cursor",
  };
  return page;
}

it("keeps the expanded catalog through same-account reconnect and rehydration", async () => {
  const user = { id: "reader", name: "Reader" };
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(sharedPage("head", "more"))
    .mockResolvedValueOnce(sharedPage("deep"));
  const { owner, gateway } = await mountTab(request, user);
  await owner.loadMoreSessionCatalog("beam");
  expectRows(owner, ["head", "deep"]);
  const depths = new Map(owner.sessionCatalogPageDepths);
  expect(depths.size).toBe(1);
  const generation = owner.sessionScopeGeneration;
  const { hello } = gateway.gateway.snapshot;
  gateway.publish({ phase: "reconnecting", hello: null, selfUser: undefined });
  gateway.publish({ phase: "connected", hello });
  owner.synchronizeSessionScope();
  expect(owner.sessionScopeGeneration).toBe(generation + 2);
  expectRows(owner, ["head", "deep"]);
  gateway.publish({ selfUser: user });
  expect(owner.sessionScopeGeneration).toBe(generation + 2);
  expect(owner.sessionCatalogPageDepths).toEqual(depths);
  expectRows(owner, ["head", "deep"]);
  expect(request).toHaveBeenCalledTimes(2);
});

it("accepts the initial catalog read when the first account resolves", async () => {
  const page = createDeferred<ReturnType<typeof sharedPage>>();
  const request = createGatewayRequestMock().mockReturnValueOnce(page.promise);
  const { owner, gateway } = await mountTab(request);
  expect(request).toHaveBeenCalledTimes(1);
  storeSidebarSessionOwnerFilter(gateway.gateway.connection.gatewayUrl, "reader", {
    ownerId: null,
    involvingMe: false,
  });
  gateway.publish({ selfUser: { id: "reader", name: "Reader" } });
  page.resolve(sharedPage("first"));
  await vi.advanceTimersByTimeAsync(0);
  expectRows(owner, ["first"]);
  expect(request).toHaveBeenCalledTimes(1);
});

it("keeps the expanded catalog and pending page on first account hydration", async () => {
  const page = createDeferred<ReturnType<typeof sharedPage>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(sharedPage("head", "more"))
    .mockResolvedValueOnce(sharedPage("deep", "last"))
    .mockReturnValueOnce(page.promise);
  const { owner, gateway } = await mountTab(request);
  await owner.loadMoreSessionCatalog("beam");
  expectRows(owner, ["head", "deep"]);
  const depths = new Map(owner.sessionCatalogPageDepths);
  expect(depths.size).toBe(1);
  const generation = owner.sessionScopeGeneration;
  const pending = owner.loadMoreSessionCatalog("beam");
  expect(request).toHaveBeenCalledTimes(3);
  storeSidebarSessionOwnerFilter(gateway.gateway.connection.gatewayUrl, "reader", {
    ownerId: null,
    involvingMe: false,
  });
  gateway.publish({ selfUser: { id: "reader", name: "Reader" } });
  expect(owner.sessionScopeGeneration).toBe(generation);
  expect(owner.sessionCatalogPageDepths).toEqual(depths);
  expectRows(owner, ["head", "deep"]);
  page.resolve(sharedPage("last"));
  await pending;
  expectRows(owner, ["head", "deep", "last"]);
  expect(request).toHaveBeenCalledTimes(3);
});

it.each([
  "account",
  "profile",
  "removal",
  "reconnect",
  "unresolved removal",
  "unresolved reconnect",
])("retires expanded shares and progress when the same client changes %s", async (change) => {
  const late = createDeferred<ReturnType<typeof sharedPage>>();
  const replacement = createDeferred<ReturnType<typeof sharedPage>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(sharedPage("old", "more"))
    .mockResolvedValueOnce(sharedPage("deep"))
    .mockReturnValueOnce(late.promise)
    .mockReturnValueOnce(replacement.promise);
  const { owner, gateway } = await mountTab(
    request,
    change.startsWith("unresolved") ? undefined : { id: "first", name: "First" },
  );
  await owner.loadMoreSessionCatalog("beam");
  expectRows(owner, ["old", "deep"]);
  const previous = owner.refreshSessionCatalogs();
  const progressId = (request.mock.calls[2]![1] as { progressId: string }).progressId;
  const hello = gateway.gateway.snapshot.hello!;
  storeSidebarSessionOwnerFilter(gateway.gateway.connection.gatewayUrl, "next", {
    ownerId: null,
    involvingMe: false,
  });
  if (change === "reconnect" || change === "unresolved reconnect") {
    gateway.publish({ phase: "reconnecting", hello: null, selfUser: undefined });
    gateway.publish({ phase: "connected", hello });
    owner.synchronizeSessionScope();
    if (change === "reconnect") {
      expectRows(owner, ["old", "deep"]);
    } else {
      expect(owner.sessionCatalogs).toEqual([]);
      expect(owner.sessionCatalogPageDepths.size).toBe(0);
    }
  }
  if (change === "profile") {
    gateway.publish({
      hello: { ...hello, auth: { ...hello.auth!, profileActivityViewerId: "next" } },
    });
  } else if (change === "removal" || change === "unresolved removal") {
    gateway.publish({ selfUser: null });
  } else {
    gateway.publish({ selfUser: { id: "next", name: "Next" } });
  }
  expect(owner.sessionCatalogs).toEqual([]);
  expect(owner.sessionCatalogPageDepths.size).toBe(0);
  const current = owner.refreshSessionCatalogs();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  try {
    replacement.resolve(sharedPage("current", "next"));
    await current;
    late.resolve(sharedPage("late"));
    await previous;
    gateway.publishEvent("sessions.catalog.host", {
      agentId: "main",
      progressId,
      catalog: sharedPage("stale").catalogs[0],
    });
    await vi.advanceTimersByTimeAsync(0);
    expectRows(owner, ["current"]);
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    visibility.mockRestore();
  }
});

async function reconnectPendingViewer(
  scope: "same" | "changed" | "missing" | "none" | "retired" | "client",
) {
  const page = createDeferred<ReturnType<typeof sharedPage>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(sharedPage("initial", "first-cursor"))
    .mockResolvedValueOnce(sharedPage("head", "more"))
    .mockResolvedValueOnce(sharedPage("deep", "old-cursor"))
    .mockResolvedValueOnce(sharedPage("current", "fresh-cursor"))
    .mockReturnValueOnce(page.promise);
  const { owner, gateway } = await mountTab(
    request,
    undefined,
    scope === "none" ? undefined : "pending",
  );
  const hello = gateway.gateway.snapshot.hello!;
  expect(gateway.gateway.snapshot.selfUser).toBeUndefined();
  expectRows(owner, ["initial"]);
  await owner.refreshSessionCatalogs();
  expectRows(owner, ["head"]);
  await owner.loadMoreSessionCatalog("beam");
  expect(request.mock.calls[1]?.[1]).not.toHaveProperty("cursors");
  expectRows(owner, ["head", "deep"]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2]?.[1]).toMatchObject({ cursors: { "gateway:local": "more" } });
  const depths = new Map(owner.sessionCatalogPageDepths);
  expect(depths.size).toBe(1);
  const progressId = (request.mock.calls[1]![1] as { progressId: string }).progressId;
  expect(progressId).toBeTruthy();
  gateway.publish({ phase: "reconnecting", hello: null });
  owner.refreshPresentation();
  expect(owner.sessionCatalogs).toEqual([]);
  const stale = () =>
    gateway.publishEvent("sessions.catalog.host", {
      agentId: "main",
      progressId,
      catalog: sharedPage("stale").catalogs[0],
    });
  stale();
  expect(owner.sessionCatalogs).toEqual([]);
  expect(request).toHaveBeenCalledTimes(3);
  if (scope === "retired") {
    gateway.gateway.snapshot.client!.retireOfflineRecoveryScope();
  }
  const recoveryScope =
    scope === "changed" ? "different" : scope === "missing" ? undefined : hello.auth?.recoveryScope;
  gateway.publish({
    phase: "connected",
    ...(scope === "client" ? { client: createTestGatewayClient(request) } : {}),
    hello: { ...hello, auth: { ...hello.auth!, recoveryScope } },
  });
  owner.refreshPresentation();
  await vi.advanceTimersByTimeAsync(0);
  expect(request.mock.calls[3]?.[1]).not.toHaveProperty("cursors");
  stale();
  return { owner, gateway, request, page, depths, stale };
}

it.each(["pending", "resolved"])(
  "rebuilds only authorized Beam pages with users.self %s on same-scope reconnect",
  async (phase) => {
    const { owner, gateway, request, page, depths, stale } = await reconnectPendingViewer("same");
    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls[4]?.[1]).toMatchObject({
      catalogId: "beam",
      cursors: { "gateway:local": "fresh-cursor" },
    });
    expect(owner.sessionCatalogPageDepths).toEqual(depths);
    expect(
      owner.sessionCatalogs.flatMap((catalog) => catalog.hosts.flatMap((host) => host.sessions)),
    ).toEqual([]);
    const self = createDeferred<ApplicationGatewaySnapshot["selfUser"]>();
    const identified = self.promise.then((selfUser) => gateway.publish({ selfUser }));
    const identify = async () => {
      self.resolve({ id: "reader", name: "Reader" });
      await identified;
      owner.refreshPresentation();
    };
    if (phase === "resolved") {
      await identify();
    }
    page.resolve(sharedPage("current-deep"));
    await vi.advanceTimersByTimeAsync(0);
    expectRows(owner, ["current", "current-deep"]);
    if (phase === "pending") {
      await identify();
    }
    stale();
    await vi.advanceTimersByTimeAsync(0);
    expectRows(owner, ["current", "current-deep"]);
    expect(owner.sessionCatalogPageDepths).toEqual(depths);
    expect(request).toHaveBeenCalledTimes(5);
  },
);

it.each(["changed", "missing", "none", "retired", "client"] as const)(
  "does not replay Beam depth with recovery scope %s",
  async (scope) => {
    const { owner, request } = await reconnectPendingViewer(scope);
    expect(owner.sessionCatalogPageDepths.size).toBe(0);
    expectRows(owner, ["current"]);
    expect(request).toHaveBeenCalledTimes(4);
  },
);

it.each(["replacement", "removal"])(
  "retires pending Beam replay on confirmed viewer %s",
  async (change) => {
    const { owner, gateway, request, page, stale } = await reconnectPendingViewer("same");
    expect(request).toHaveBeenCalledTimes(5);
    if (change === "replacement") {
      gateway.publish({ selfUser: { id: "reader", name: "Reader" } });
      expect(owner.sessionCatalogPageDepths.size).toBe(1);
      gateway.publish({ selfUser: { id: "next", name: "Next" } });
    } else {
      gateway.publish({ selfUser: null });
    }
    expect(owner.sessionCatalogPageDepths.size).toBe(0);
    expect(owner.sessionCatalogs).toEqual([]);
    request.mockResolvedValueOnce(sharedPage("replacement", "new-cursor"));
    owner.refreshPresentation();
    page.resolve(sharedPage("late"));
    stale();
    await vi.advanceTimersByTimeAsync(0);
    expectRows(owner, ["replacement"]);
    expect(request).toHaveBeenCalledTimes(6);
    expect(request.mock.calls[5]?.[1]).not.toHaveProperty("cursors");
  },
);

it("withdraws fresh rows and rejects a superseded refresh and its progressive publication", async () => {
  const oldRead = createDeferred<ReturnType<typeof fresh>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(fresh(["previous"]))
    .mockReturnValueOnce(oldRead.promise)
    .mockResolvedValueOnce(fresh(["current"]));
  const { owner, gateway } = await mountTab(request);
  const pending = owner.refreshSessionCatalogs();
  expect(owner.sessionCatalogs[0]?.hosts[0]?.sessions).toEqual([]);
  expect(owner.sessionCatalogs[0]?.hosts[0]?.nextCursor).toBeUndefined();
  const oldProgress = (request.mock.calls[1]![1] as { progressId: string }).progressId;
  owner.sessionCatalogLive.clear();
  await owner.refreshSessionCatalogs();
  oldRead.resolve(fresh(["revoked"]));
  await pending;
  gateway.publishEvent("sessions.catalog.host", {
    agentId: "main",
    progressId: oldProgress,
    catalog: fresh(["revoked"]).catalogs[0],
  });
  expectRows(owner, ["current"]);
});

it("reauthorizes the expanded window before Load More and withdraws it on failure", async () => {
  const head = createDeferred<ReturnType<typeof fresh>>();
  const deep = createDeferred<ReturnType<typeof fresh>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(fresh(["revoked"], "old-next"))
    .mockReturnValueOnce(head.promise)
    .mockReturnValueOnce(deep.promise)
    .mockRejectedValueOnce(new Error("Source unavailable"))
    .mockResolvedValueOnce(fresh(["retry-head"], "retry-next"))
    .mockResolvedValueOnce(fresh(["retry-deep"], "still-more"));
  const { owner, sidebar } = await mountTab(request);
  const more = loadMoreSessionCatalog(owner, "codex");
  expect(request.mock.calls[1]?.[1]).not.toHaveProperty("cursors");
  expect(owner.sessionCatalogs[0]?.hosts[0]?.sessions).toEqual([]);
  head.resolve(fresh(["new-head"], "new-next"));
  await vi.advanceTimersByTimeAsync(0);
  expect(owner.sessionCatalogs[0]?.hosts[0]?.sessions).toEqual([]);
  deep.resolve(fresh(["new-deep"]));
  await more;
  expectRows(owner, ["new-head", "new-deep"]);
  await owner.refreshSessionCatalogs();
  expect(owner.sessionCatalogs[0]?.hosts[0]).toMatchObject({
    sessions: [],
    error: { message: "Source unavailable" },
  });
  expect(owner.sessionCatalogs[0]?.hosts[0]?.nextCursor).toBeUndefined();
  expect(owner.sessionCatalogs[0]?.pending).not.toBe(true);
  await settleLitElement(sidebar);
  const retry = sidebar.querySelector<HTMLButtonElement>(
    '[data-session-catalog-load-more="codex"]',
  );
  expect(retry?.textContent?.trim()).toBe("Retry");
  retry!.click();
  await vi.advanceTimersByTimeAsync(0);
  expectRows(owner, ["retry-head", "retry-deep"]);
  expect(request).toHaveBeenCalledTimes(6);
  expect(owner.sessionCatalogs[0]?.hosts[0]?.nextCursor).toBe("still-more");
});

it("replays an expanded window when a fresh host arrives after the aggregate response", async () => {
  const pendingPage = fresh([]);
  pendingPage.catalogs[0]!.hosts[0]!.pending = true;
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(fresh(["old-head"], "next"))
    .mockResolvedValueOnce(fresh(["old-head"], "next"))
    .mockResolvedValueOnce(fresh(["old-deep"]))
    .mockResolvedValueOnce(pendingPage)
    .mockResolvedValueOnce(fresh(["new-deep"]));
  const { owner, gateway } = await mountTab(request);
  await loadMoreSessionCatalog(owner, "codex");
  await owner.refreshSessionCatalogs();
  expect(owner.sessionCatalogs[0]?.hosts[0]?.sessions).toEqual([]);
  gateway.publishEvent("sessions.catalog.host", {
    agentId: "main",
    progressId: (request.mock.calls[3]![1] as { progressId: string }).progressId,
    catalog: fresh(["new-head"], "next").catalogs[0],
  });
  await vi.advanceTimersByTimeAsync(0);
  expectRows(owner, ["new-head", "new-deep"]);
});

it("matches the first observed fresh host with linear ID reads even without expanded pages", async () => {
  const entries = Array.from({ length: 32 }, (_, index) => ({
    id: `host-${index}`,
    rows: [`row-${index}`],
  }));
  const observed = freshHosts(
    ...entries,
    { id: "host-0", rows: ["second"] },
    { id: "withdrawn", rows: [] },
    { id: "withdrawn", rows: ["stale"] },
  ).catalogs;
  const hosts = observed[0]!.hosts;
  let reads = 0;
  for (const host of hosts) {
    const id = host.hostId;
    Object.defineProperty(host, "hostId", {
      get() {
        reads += 1;
        return id;
      },
    });
  }
  const root = freshHosts(...entries.toReversed());
  const request = createGatewayRequestMock().mockResolvedValueOnce(root);
  const client = createTestGatewayClient(request);
  let result: SessionCatalog[] = [];
  await refreshSessionCatalogsLive({
    live: new SessionCatalogLiveState(),
    client,
    agentId: "main",
    generation: 1,
    currentGeneration: () => 1,
    currentClient: () => client,
    catalogs: () => observed,
    pageDepths: new Map(),
    connected: () => false,
    withdrawPrevious: vi.fn(),
    applyFinal: (catalogs) => {
      result = catalogs;
    },
    continueRefresh: async () => {},
    applyError: (error) => {
      throw error;
    },
    refresh: async () => {},
  });
  // Allow the merge, page replay and reconciliation passes, but not a scan per host.
  expect(reads).toBeLessThanOrEqual(8 * hosts.length);
  expect(request).toHaveBeenCalledTimes(1);
  const finalHosts = result[0]!.hosts;
  expect(finalHosts.map((host) => host.hostId)).toEqual(entries.toReversed().map(({ id }) => id));
  expect(finalHosts[0]).toBe(root.catalogs[0]!.hosts[0]);
  expect(finalHosts.at(-1)).toBe(hosts[entries.length]);
});

it("keeps a progressive host published while a sibling expanded page is still pending", async () => {
  const sibling = createDeferred<ReturnType<typeof freshHosts>>();
  const first = () =>
    freshHosts(
      { id: "a", rows: ["old-a"], cursor: "a-next" },
      { id: "b", rows: ["old-b"], cursor: "b-next" },
    );
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(first())
    .mockResolvedValueOnce(first())
    .mockResolvedValueOnce(freshHosts({ id: "a", rows: ["old-a-deep"] }))
    .mockResolvedValueOnce(freshHosts({ id: "b", rows: ["old-b-deep"] }))
    .mockResolvedValueOnce(
      freshHosts(
        { id: "a", rows: [], pending: true },
        { id: "b", rows: ["new-b"], cursor: "b-next" },
      ),
    )
    .mockReturnValueOnce(sibling.promise)
    .mockResolvedValueOnce(freshHosts({ id: "a", rows: ["new-a-deep"] }));
  const { owner, gateway } = await mountTab(request);
  await loadMoreSessionCatalog(owner, "codex");
  const refresh = owner.refreshSessionCatalogs();
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(6);
  gateway.publishEvent("sessions.catalog.host", {
    agentId: "main",
    progressId: (request.mock.calls[4]![1] as { progressId: string }).progressId,
    catalog: freshHosts({ id: "a", rows: ["new-a"], cursor: "a-next" }).catalogs[0],
  });
  sibling.resolve(freshHosts({ id: "b", rows: ["new-b-deep"] }));
  await refresh;
  expect(
    owner.sessionCatalogs[0]?.hosts.map((host) => host.sessions.map((row) => row.threadId)),
  ).toEqual([
    ["new-a", "new-a-deep"],
    ["new-b", "new-b-deep"],
  ]);
});

it("reads discovery IDs once and requests selected cursors in catalog order", async () => {
  const page = freshHosts(
    { id: "a", rows: ["first"], cursor: "a-next" },
    { id: "b", rows: [], cursor: "b-next" },
    { id: "c", rows: [], cursor: "c-next" },
    { id: "d", rows: [] },
  );
  delete page.catalogs[0]!.requiresFreshList;
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ catalogs: [] });
  const { owner } = await mountTab(request);
  await loadMoreSessionCatalog(owner, "codex", [], true);
  expect(request).toHaveBeenCalledTimes(1);

  let reads = 0;
  const selected = new Proxy(["c", "c", "B", "d", "a"], {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) {
        reads += 1;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  await loadMoreSessionCatalog(owner, "codex", selected, true);
  expect(reads).toBeLessThanOrEqual(selected.length);
  expect(request.mock.calls[1]?.[1]).toMatchObject({
    hostIds: ["a", "c"],
    cursors: { a: "a-next", c: "c-next" },
  });
});

it("rejects an ordinary hidden-page reply after a new root reuses its cursor", async () => {
  const pendingPage = createDeferred<ReturnType<typeof catalogPage>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(catalogFixture(["first"]))
    .mockResolvedValueOnce(catalogFixture([], "same-cursor"))
    .mockReturnValueOnce(pendingPage.promise)
    .mockResolvedValueOnce(catalogFixture(["replacement"], "same-cursor"));
  const { owner } = await mountTab(request);
  const previous = owner.refreshSessionCatalogs();
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(3);
  await owner.refreshSessionCatalogs();
  pendingPage.resolve(catalogFixture(["obsolete-page"]));
  await previous;
  expectRows(owner, ["replacement"]);
  expect(owner.sessionCatalogs[0]?.hosts[0]?.nextCursor).toBe("same-cursor");
  expect(owner.loadingMoreSessionCatalogIds.size).toBe(0);
});

it("sends the incoming viewer's relation on the first automatic replacement list", async () => {
  const old = sharedPage("old", "more");
  old.catalogs[0]!.capabilities.profileRelation = true;
  const replacement = createDeferred<ReturnType<typeof sharedPage>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(old)
    .mockResolvedValueOnce(sharedPage("deep"))
    .mockReturnValueOnce(replacement.promise)
    .mockResolvedValue(sharedPage("current"));
  const { owner, gateway } = await mountTab(request, { id: "outgoing", name: "Outgoing" });
  await owner.loadMoreSessionCatalog("beam");
  expectRows(owner, ["old", "deep"]);
  expect(owner.sessionCatalogPageDepths.size).toBe(1);
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty("profileRelation");
  storeSidebarSessionOwnerFilter(gateway.gateway.connection.gatewayUrl, "incoming", {
    ownerId: null,
    involvingMe: true,
  });
  gateway.publish({ selfUser: { id: "incoming", name: "Incoming" } });
  expect(owner.sessionCatalogs).toEqual([]);
  expect(owner.sessionCatalogPageDepths.size).toBe(0);
  owner.refreshPresentation();
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2]?.[0]).toBe("sessions.catalog.list");
  expect(request.mock.calls[2]?.[1]).not.toHaveProperty("cursors");
  expect(request.mock.calls[2]?.[1]).toMatchObject({
    profileRelation: { relationship: "involving", target: { type: "me" } },
  });
  expect(owner.sessionCatalogs).toEqual([]);
  replacement.resolve(sharedPage("current"));
  await vi.advanceTimersByTimeAsync(0);
  owner.refreshPresentation();
  await vi.advanceTimersByTimeAsync(0);
  expectRows(owner, ["current"]);
  expect(owner.sessionCatalogProfileRelation).toBeUndefined();
  await owner.refreshSessionCatalogs();
  expect(request.mock.calls.at(-1)?.[1]).not.toHaveProperty("profileRelation");
});

function relationPage(id: string, cursor?: string) {
  const page = sharedPage(id, cursor);
  page.catalogs[0]!.capabilities.profileRelation = true;
  return page;
}

it.each(["aggregate", "progress"])(
  "keeps Involving me through mixed provider replacement after %s support",
  async (source) => {
    const outgoing = createDeferred<ReturnType<typeof sharedPage>>();
    const incoming = createDeferred<ReturnType<typeof sharedPage>>();
    const request = createGatewayRequestMock()
      .mockReturnValueOnce(outgoing.promise)
      .mockReturnValueOnce(incoming.promise)
      .mockResolvedValue(relationPage("later"));
    const { gateway, owner } = await mountTab(request, { id: "first", name: "First" });
    const publish = (index: number, page: ReturnType<typeof sharedPage>) =>
      gateway.publishEvent("sessions.catalog.host", {
        agentId: "main",
        progressId: (request.mock.calls[index]![1] as { progressId: string }).progressId,
        catalog: page.catalogs[0],
      });
    if (source === "aggregate") {
      outgoing.resolve(relationPage("old"));
    } else {
      publish(0, relationPage("old"));
    }
    await vi.advanceTimersByTimeAsync(0);
    expectRows(owner, ["old"]);
    storeSidebarSessionOwnerFilter(gateway.gateway.connection.gatewayUrl, "next", {
      ownerId: null,
      involvingMe: true,
    });
    gateway.publish({ selfUser: { id: "next", name: "Next" } });
    owner.refreshPresentation();
    expect(owner.sessionCatalogs).toEqual([]);
    const relation = { relationship: "involving", target: { type: "me" } };
    expect(owner.sessionCatalogProfileRelation).toEqual(relation);
    if (source === "progress") {
      outgoing.resolve(sharedPage("late"));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.sessionCatalogs).toEqual([]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1]).toHaveProperty("profileRelation", relation);
    const native = catalogFixture(["native"]);
    const current = relationPage("current");
    const nativeFirst = source === "aggregate";
    publish(1, nativeFirst ? native : current);
    publish(0, relationPage("stale"));
    await vi.advanceTimersByTimeAsync(0);
    owner.refreshPresentation();
    expectRows(owner, [nativeFirst ? "native" : "current"]);
    expect(owner.sessionCatalogs).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(owner.sessionCatalogProfileRelation).toEqual(relation);
    publish(1, nativeFirst ? current : native);
    owner.refreshPresentation();
    const catalogs = [...current.catalogs, ...native.catalogs];
    expect(owner.sessionCatalogs).toEqual(catalogs);
    incoming.resolve({ catalogs });
    await vi.advanceTimersByTimeAsync(0);
    owner.refreshPresentation();
    expect(owner.sessionCatalogs).toEqual(catalogs);
    expect(request).toHaveBeenCalledTimes(2);
    await owner.refreshSessionCatalogs();
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[2]?.[1]).toHaveProperty("profileRelation", relation);
    expectRows(owner, ["later"]);
  },
);

it("keeps support across incomplete lists but forgets it on final absence and client change", async () => {
  const absent = createDeferred<ReturnType<typeof catalogFixture>>();
  const rediscover = createDeferred<ReturnType<typeof relationPage>>();
  const pending = catalogFixture([]);
  pending.catalogs[0]!.pending = true;
  const failed = catalogFixture([]);
  failed.catalogs[0]!.hosts[0]!.error = { code: "unavailable", message: "offline" };
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(relationPage("old"))
    .mockResolvedValueOnce(pending)
    .mockResolvedValueOnce(failed)
    .mockReturnValueOnce(absent.promise)
    .mockReturnValueOnce(rediscover.promise)
    .mockResolvedValue(relationPage("again"));
  const { owner, gateway } = await mountTab(request, { id: "first", name: "First" });
  storeSidebarSessionOwnerFilter(gateway.gateway.connection.gatewayUrl, "next", {
    ownerId: null,
    involvingMe: true,
  });
  gateway.publish({ selfUser: { id: "next", name: "Next" } });
  owner.refreshPresentation();
  await vi.advanceTimersByTimeAsync(0);
  const relation = { relationship: "involving", target: { type: "me" } };
  expect(owner.sessionCatalogProfileRelation).toEqual(relation);
  await owner.refreshSessionCatalogs();
  expect(owner.sessionCatalogProfileRelation).toEqual(relation);
  const check = owner.refreshSessionCatalogs();
  expect(request).toHaveBeenCalledTimes(4);
  for (const [, params] of request.mock.calls.slice(1)) {
    expect(params).toHaveProperty("profileRelation", relation);
  }
  absent.resolve(catalogFixture(["native"]));
  await check;
  expect(owner.sessionCatalogProfileRelation).toBeUndefined();
  owner.refreshPresentation();
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(5);
  expect(request.mock.calls[4]?.[1]).not.toHaveProperty("profileRelation");
  rediscover.resolve(relationPage("again"));
  await vi.advanceTimersByTimeAsync(0);
  expect(owner.sessionCatalogProfileRelation).toEqual(relation);
  const next = createGatewayRequestMock().mockResolvedValue(catalogFixture(["replacement"]));
  gateway.publish({ client: createTestGatewayClient(next) });
  expect(owner.sessionCatalogs).toEqual([]);
  owner.refreshPresentation();
  await vi.advanceTimersByTimeAsync(0);
  expect(next.mock.calls[0]?.[1]).not.toHaveProperty("profileRelation");
  expectRows(owner, ["replacement"]);
});

const mySessions: SessionCatalogProfileRelation = { relationship: "owned", target: { type: "me" } };

function rememberedPage(id: string, cursor?: string) {
  const page = relationPage(id, cursor);
  page.catalogs[0]!.hosts[0]!.profileRelation = mySessions;
  return page;
}

async function mountRememberedViewer() {
  const pending = createDeferred<ReturnType<typeof relationPage>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(relationPage("unfiltered"))
    .mockResolvedValueOnce(rememberedPage("head", "more"))
    .mockResolvedValueOnce(rememberedPage("deep", "last"))
    .mockResolvedValueOnce(rememberedPage("current", "next"))
    .mockReturnValueOnce(pending.promise);
  const { owner, gateway, sidebar } = await mountTab(request, undefined, "remembered");
  const self = createDeferred<ApplicationGatewaySnapshot["selfUser"]>();
  const identified = self.promise.then((selfUser) => gateway.publish({ selfUser }));
  owner.refreshPresentation();
  await vi.advanceTimersByTimeAsync(0);
  expect(sidebar.sessionOwnerFilterId).toBe("reader");
  expectRows(owner, ["head"]);
  await owner.loadMoreSessionCatalog("beam");
  expectRows(owner, ["head", "deep"]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[2]?.[1]).toMatchObject({ cursors: { "gateway:local": "more" } });
  const depths = new Map(owner.sessionCatalogPageDepths);
  expect(depths.size).toBe(1);
  return { owner, gateway, sidebar, request, depths, pending, self, identified };
}

it.each(["startup", "reconnect"])(
  "keeps the remembered My sessions window as users.self settles during %s",
  async (phase) => {
    const { owner, gateway, sidebar, request, depths, pending, self, identified } =
      await mountRememberedViewer();
    if (phase === "reconnect") {
      const { hello } = gateway.gateway.snapshot;
      gateway.publish({ phase: "reconnecting", hello: null });
      owner.refreshPresentation();
      expectRows(owner, ["head", "deep"]);
      gateway.publish({ phase: "connected", hello });
      owner.refreshPresentation();
      expect(owner.sessionCatalogPageDepths).toEqual(depths);
      await vi.advanceTimersByTimeAsync(0);
      expect(request.mock.calls[4]?.[1]).toMatchObject({ cursors: { "gateway:local": "next" } });
    }
    const generation = owner.sessionScopeGeneration;
    self.resolve({ id: "reader", name: "Reader" });
    await identified;
    owner.refreshPresentation();
    expect(owner.sessionScopeGeneration).toBe(generation);
    expect(owner.sessionCatalogPageDepths).toEqual(depths);
    expect(sidebar.sessionOwnerFilterId).toBe("reader");
    expect(owner.sessionCatalogProfileRelation).toEqual(mySessions);
    if (phase === "reconnect") {
      pending.resolve(rememberedPage("current-deep"));
      await vi.advanceTimersByTimeAsync(0);
      expectRows(owner, ["current", "current-deep"]);
    } else {
      expectRows(owner, ["head", "deep"]);
    }
    expect(request).toHaveBeenCalledTimes(phase === "reconnect" ? 5 : 3);
    for (const [, params] of request.mock.calls.slice(1)) {
      expect(params).toHaveProperty("profileRelation", mySessions);
    }
  },
);

it.each(["account", "recovery", "removal", "profile"])(
  "withdraws remembered rows and in-flight pagination on a change of %s",
  async (change) => {
    const { owner, gateway, request, pending, self, identified } = await mountRememberedViewer();
    const refresh = owner.refreshSessionCatalogs();
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls[4]?.[1]).toMatchObject({ cursors: { "gateway:local": "next" } });
    if (change === "profile") {
      const hello = gateway.gateway.snapshot.hello!;
      gateway.publish({
        hello: { ...hello, auth: { ...hello.auth!, profileActivityViewerId: "other" } },
      });
    } else if (change === "recovery") {
      const hello = gateway.gateway.snapshot.hello!;
      gateway.publish({
        hello: { ...hello, auth: { ...hello.auth!, recoveryScope: "other-scope" } },
      });
    } else {
      self.resolve(change === "removal" ? null : { id: "other", name: "Other" });
      await identified;
    }
    owner.refreshPresentation();
    expect(owner.sessionCatalogPageDepths.size).toBe(0);
    expect(owner.sessionCatalogs).toEqual([]);
    pending.resolve(rememberedPage("late"));
    await refresh;
    expect(owner.sessionCatalogs).toEqual([]);
    if (change === "removal") {
      gateway.publish({ selfUser: undefined });
      owner.refreshPresentation();
      expect(owner.sessionCatalogs).toEqual([]);
      expect(owner.sessionCatalogProfileRelation).toBeUndefined();
    }
  },
);

it.each(["reader", "other"])(
  "keeps the selected owner %s and expanded pages while the account rehydrates",
  async (ownerId) => {
    const user = { id: "reader", name: "Reader" };
    const relation: SessionCatalogProfileRelation = {
      relationship: "owned",
      target: ownerId === user.id ? { type: "me" } : { type: "local-profile", id: ownerId },
    };
    const owned = (id: string, cursor?: string) => {
      const page = relationPage(id, cursor);
      page.catalogs[0]!.hosts[0]!.profileRelation = relation;
      return page;
    };
    const pending = createDeferred<ReturnType<typeof relationPage>>();
    const request = createGatewayRequestMock()
      .mockResolvedValueOnce(relationPage("unfiltered"))
      .mockResolvedValueOnce(owned("head", "more"))
      .mockResolvedValueOnce(owned("deep"))
      .mockResolvedValueOnce(owned("current", "next"))
      .mockReturnValueOnce(pending.promise);
    const { owner, gateway, sidebar } = await mountTab(request, user);
    const hello = {
      ...gateway.gateway.snapshot.hello!,
      policy: {
        ...gateway.gateway.snapshot.hello!.policy,
        hasMultipleSessionSharingIdentities: true,
      },
    };
    gateway.publish({ hello });
    sidebar.setSessionOwnerFilter(ownerId);
    await settleLitElement(sidebar);
    owner.refreshPresentation();
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.sessionCatalogProfileRelation).toEqual(relation);
    expectRows(owner, ["head"]);
    await owner.loadMoreSessionCatalog("beam");
    expectRows(owner, ["head", "deep"]);
    const depths = new Map(owner.sessionCatalogPageDepths);
    expect(depths.size).toBe(1);
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[2]?.[1]).toMatchObject({ cursors: { "gateway:local": "more" } });
    gateway.publish({ phase: "reconnecting", hello: null, selfUser: undefined });
    gateway.publish({ phase: "connected", hello });
    owner.refreshPresentation();
    expect(sidebar.sessionOwnerFilterId).toBe(ownerId);
    expect(owner.sessionCatalogProfileRelation).toEqual(relation);
    expectRows(owner, ["head", "deep"]);
    expect(owner.sessionCatalogPageDepths).toEqual(depths);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls[4]?.[1]).toMatchObject({ cursors: { "gateway:local": "next" } });
    gateway.publish({ selfUser: user });
    owner.refreshPresentation();
    expect(owner.sessionCatalogPageDepths).toEqual(depths);
    pending.resolve(owned("current-deep"));
    await vi.advanceTimersByTimeAsync(0);
    expectRows(owner, ["current", "current-deep"]);
    expect(request).toHaveBeenCalledTimes(5);
    for (const [, params] of request.mock.calls.slice(1)) {
      expect(params).toHaveProperty("profileRelation", relation);
    }
  },
);

it.each(["incoming", "outgoing"])(
  "targets the selected owner %s using the new profile, not the retained display account",
  async (ownerId) => {
    const request = createGatewayRequestMock()
      .mockResolvedValueOnce(relationPage("old"))
      .mockResolvedValueOnce(relationPage("current"));
    const { owner, gateway, sidebar } = await mountTab(request, {
      id: "outgoing",
      name: "Outgoing",
    });
    const hello = gateway.gateway.snapshot.hello!;
    storeSidebarSessionOwnerFilter(gateway.gateway.connection.gatewayUrl, "incoming", {
      ownerId,
      involvingMe: false,
    });
    gateway.publish({
      selfUser: undefined,
      hello: { ...hello, auth: { ...hello.auth!, profileActivityViewerId: "incoming" } },
    });
    owner.refreshPresentation();
    expect(owner.sessionCatalogs).toEqual([]);
    expect(sidebar.sessionOwnerFilterId).toBe(ownerId);
    expect(request.mock.calls[1]?.[1]).toMatchObject({
      profileRelation: {
        relationship: "owned",
        target: ownerId === "incoming" ? { type: "me" } : { type: "local-profile", id: ownerId },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expectRows(owner, ["current"]);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it("keeps profile-less pages while presentation synchronizes during reconnect", async () => {
  const head = createDeferred<ReturnType<typeof sharedPage>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(sharedPage("head", "more"))
    .mockResolvedValueOnce(sharedPage("deep"))
    .mockReturnValueOnce(head.promise)
    .mockResolvedValueOnce(sharedPage("new-deep"));
  const { owner, gateway } = await mountTab(request, null);
  await owner.loadMoreSessionCatalog("beam");
  expectRows(owner, ["head", "deep"]);
  const depths = new Map(owner.sessionCatalogPageDepths);
  expect(depths.size).toBe(1);
  const generation = owner.sessionScopeGeneration;
  const { hello } = gateway.gateway.snapshot;
  gateway.publish({ phase: "reconnecting", hello: null, selfUser: undefined });
  gateway.publish({ phase: "connected", hello });
  owner.refreshPresentation();
  expect(owner.sessionScopeGeneration).toBe(generation + 2);
  expectRows(owner, ["head", "deep"]);
  expect(request).toHaveBeenCalledTimes(3);
  gateway.publish({ selfUser: null });
  owner.refreshPresentation();
  expect(owner.sessionScopeGeneration).toBe(generation + 2);
  expect(owner.sessionCatalogPageDepths).toEqual(depths);
  expectRows(owner, ["head", "deep"]);
  expect(request).toHaveBeenCalledTimes(3);
  head.resolve(sharedPage("new-head", "next"));
  await vi.advanceTimersByTimeAsync(0);
  expectRows(owner, ["new-head", "new-deep"]);
  expect(request).toHaveBeenCalledTimes(4);
  expect(request.mock.calls[3]?.[1]).toMatchObject({ cursors: { "gateway:local": "next" } });
});
