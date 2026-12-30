/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  mountCatalog,
  settleCatalog,
} from "../test-helpers/app-sidebar-cases/compact.test-support.ts";
import { catalogPage } from "../test-helpers/app-sidebar.ts";
import "../test-helpers/app-sidebar-suite.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../test-helpers/gateway-client.ts";
import "./app-sidebar.tsx";

const outage = vi.hoisted(() => ({
  entered: Promise.withResolvers<void>(),
  wait: Promise.resolve(),
}));

// mock-isolation: Hold the paging chunk across refreshes before the actual replay code can run.
vi.mock("./app-sidebar-session-catalog-pages.ts", async (importOriginal) => {
  outage.entered.resolve();
  await outage.wait;
  return importOriginal<typeof import("./app-sidebar-session-catalog-pages.ts")>();
});

function beam(name: string, cursor?: string) {
  return catalogPage([{ threadId: name, name }], cursor, "beam");
}

it("publishes peers and admits another root while an expanded window waits for code", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const release = createDeferred<void>();
  outage.wait = release.promise;
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(beam("Original", "more"))
    .mockResolvedValueOnce(beam("Expanded", "last"))
    .mockResolvedValueOnce({
      catalogs: [...beam("Stale", "old").catalogs, ...catalogPage([], "discover").catalogs],
    })
    .mockResolvedValueOnce(catalogPage([{ threadId: "peer", name: "Discovered peer" }]))
    .mockResolvedValueOnce({
      catalogs: [
        ...beam("Latest", "current").catalogs,
        ...catalogPage([{ threadId: "peer", name: "Updated peer" }]).catalogs,
      ],
    })
    .mockResolvedValueOnce(beam("Replacement"));
  const { sidebar, gateway } = await mountCatalog(createTestGatewayClient(request), {
    snapshot: { selfUser: { id: "first", name: "First" } },
  });
  const owner = sidebar.sessionData;
  const calls = () =>
    request.mock.calls.map(([, params]) =>
      params && typeof params === "object" && "cursors" in params ? params.cursors : "root",
    );
  try {
    await settleCatalog(sidebar);
    await owner.loadMoreSessionCatalog("beam");
    await outage.entered.promise;
    expect(sidebar.textContent).toContain("Expanded");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5000);
    await sidebar.updateComplete;
    expect(calls()).toEqual([
      "root",
      { "gateway:local": "more" },
      "root",
      { "gateway:local": "discover" },
    ]);
    expect(sidebar.textContent).toContain("Discovered peer");
    expect(sidebar.textContent).not.toContain("Stale");
    await owner.refreshSessionCatalogs();
    await sidebar.updateComplete;
    expect(sidebar.textContent).toContain("Updated peer");
    expect(owner.sessionCatalogLive.requestGeneration).toBeNull();
    gateway.publish({ selfUser: { id: "second", name: "Second" } });
    expect(owner.sessionCatalogs).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    release.resolve();
    await settleCatalog(sidebar);
  }
  expect(sidebar.textContent).toContain("Replacement");
  expect(sidebar.textContent).not.toContain("Expanded");
  expect(calls().slice(4)).toEqual(["root", "root"]);
});
