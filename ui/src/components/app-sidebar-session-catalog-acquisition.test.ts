/* @vitest-environment jsdom */
import { lazyModule } from "solid-js";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  catalogGateway,
  mountCatalog,
  settleCatalog,
  startCatalog,
} from "../test-helpers/app-sidebar-cases/compact.test-support.ts";
import {
  catalogPage,
  createContext,
  createSessions,
  createSidebarElement,
} from "../test-helpers/app-sidebar.ts";
import { createApplicationContextProvider } from "../test-helpers/application-context.ts";
import "../test-helpers/app-sidebar-suite.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../test-helpers/gateway-client.ts";
import * as loader from "./app-sidebar-session-catalog-loader.ts";
import "./app-sidebar.tsx";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
});

function aggregate(cursor: string, name: string) {
  const peer = catalogPage([{ threadId: name, name }], "peer-next", "beam").catalogs[0]!;
  return {
    catalogs: [...catalogPage([], cursor).catalogs, { ...peer, requiresFreshList: true as const }],
  };
}

const loaded = { hasLoaded: true, stale: false, awaitingGateway: false, error: null };

async function coldDiscovery() {
  const acquire = loader.loadSidebarSessionCatalog;
  const gate = createDeferred();
  const cold = lazyModule(async () => {
    await gate.promise;
    return acquire();
  });
  const load = vi.spyOn(loader, "loadSidebarSessionCatalog").mockImplementation(cold);
  Object.assign(load, cold);
  const list = createDeferred<ReturnType<typeof aggregate>>();
  const request = createGatewayRequestMock().mockReturnValueOnce(list.promise);
  const gateway = catalogGateway(createTestGatewayClient(request));
  const provider = createApplicationContextProvider(
    createContext(gateway.gateway, createSessions("main", ["agent:main:main"])),
  );
  const sidebar = await createSidebarElement();
  provider.append(sidebar.hostElement);
  document.body.append(provider);
  onTestFinished(() => provider.remove());
  await sidebar.updateComplete;
  await startCatalog(sidebar);
  const owner = sidebar.sessionData;
  const peek = vi.spyOn(loader.loadSidebarSessionCatalog, "peek");
  list.resolve(aggregate("old", "Healthy"));
  await vi.advanceTimersByTimeAsync(0);
  expect(peek).toHaveReturnedWith(undefined);
  expect(load).toHaveBeenCalled();
  expect(owner.sessionCatalogRefreshStatus).toEqual(loaded);
  expect(owner.sessionCatalogPageDepths.size).toBe(0);
  expect(owner.sessionCatalogs[0]?.hosts[0]?.nextCursor).toBe("old");
  expect(request).toHaveBeenCalledTimes(1);
  return {
    sidebar,
    owner,
    request,
    reject: async () => {
      gate.reject(new TypeError("Failed to fetch dynamically imported module"));
      load.mockRestore();
      await settleCatalog(sidebar);
    },
  };
}

it("keeps the published list when cold discovery cannot load and resumes from a new root", async () => {
  const { sidebar, owner, request, reject } = await coldDiscovery();
  const peer = owner.sessionCatalogs[1];
  await reject();
  expect(request).toHaveBeenCalledTimes(1);
  const host = owner.sessionCatalogs[1]?.hosts[0];
  expect({
    panel: owner.sessionCatalogRefreshStatus,
    cursor: host?.nextCursor,
    rows: host?.sessions.map((row) => row.threadId),
  }).toEqual({ panel: loaded, cursor: "peer-next", rows: ["Healthy"] });
  expect(owner.sessionCatalogs[1]).toBe(peer);
  expect(owner.sessionCatalogPageDepths.size).toBe(0);
  request
    .mockResolvedValueOnce(aggregate("current", "Updated"))
    .mockResolvedValueOnce(catalogPage([{ threadId: "visible", name: "Discovered" }]));
  await owner.refreshSessionCatalogs();
  await settleCatalog(sidebar);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenNthCalledWith(
    3,
    "sessions.catalog.list",
    expect.objectContaining({ cursors: { "gateway:local": "current" } }),
  );
  expect(owner.sessionCatalogs.map((c) => c.hosts[0]?.sessions.map((row) => row.threadId))).toEqual(
    [["visible"], ["Updated"]],
  );
  expect(owner.sessionCatalogRefreshStatus).toEqual(loaded);
});

it("ignores a late runtime rejection after a newer list supersedes discovery", async () => {
  const { owner, request, reject } = await coldDiscovery();
  request.mockResolvedValueOnce(catalogPage([{ threadId: "new", name: "Replacement" }]));
  await owner.refreshSessionCatalogs();
  const current = owner.sessionCatalogs;
  await reject();
  expect(request).toHaveBeenCalledTimes(2);
  expect(owner.sessionCatalogs).toBe(current);
  expect(current[0]?.hosts[0]?.sessions[0]?.threadId).toBe("new");
  expect(owner.sessionCatalogRefreshStatus).toEqual(loaded);
});

it("still withdraws a fresh peer when the list RPC itself fails", async () => {
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce({ catalogs: [aggregate("unused", "Healthy").catalogs[1]!] })
    .mockRejectedValueOnce(new Error("list unavailable"));
  const { sidebar } = await mountCatalog(createTestGatewayClient(request));
  await settleCatalog(sidebar);
  const owner = sidebar.sessionData;
  expect(owner.sessionCatalogs[0]?.hosts[0]?.sessions[0]?.threadId).toBe("Healthy");
  await owner.refreshSessionCatalogs();
  expect(request).toHaveBeenCalledTimes(2);
  expect(owner.sessionCatalogRefreshStatus).toMatchObject({
    hasLoaded: true,
    stale: true,
    error: expect.stringContaining("list unavailable"),
  });
  expect(owner.sessionCatalogs[0]?.hosts[0]?.sessions).toEqual([]);
  expect(owner.sessionCatalogs[0]?.hosts[0]?.nextCursor).toBeUndefined();
});
