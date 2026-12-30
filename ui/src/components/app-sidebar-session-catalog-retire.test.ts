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

it("keeps only current replay work and releases it on manual replacement or viewer change", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const release = createDeferred<void>();
  outage.wait = release.promise;
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(beam("Original", "more"))
    .mockResolvedValueOnce(beam("Expanded", "last"));
  const { sidebar, gateway } = await mountCatalog(createTestGatewayClient(request), {
    snapshot: { selfUser: { id: "first", name: "First" } },
  });
  const owner = sidebar.sessionData;
  try {
    await settleCatalog(sidebar);
    await owner.loadMoreSessionCatalog("beam");
    await outage.entered.promise;
    for (let i = 0; i < 32; i++) {
      request.mockResolvedValueOnce(beam("Stale", "old" + i));
      await owner.refreshSessionCatalogs();
      expect(owner.sessionCatalogLive.pendingReplays.size).toBe(1);
    }
    request.mockResolvedValueOnce(beam("New manual"));
    await owner.loadMoreSessionCatalog("beam");
    await sidebar.updateComplete;
    expect(sidebar.textContent).toContain("New manual");
    expect(owner.sessionCatalogLive.pendingReplays.size).toBe(0);
    request.mockResolvedValueOnce(beam("Stale", "old"));
    await owner.refreshSessionCatalogs();
    expect(owner.sessionCatalogLive.pendingReplays.size).toBe(1);
    request.mockResolvedValueOnce(beam("Replacement"));
    gateway.publish({ selfUser: { id: "second", name: "Second" } });
    expect(owner.sessionCatalogLive.pendingReplays.size).toBe(0);
    expect(owner.sessionCatalogs).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    release.resolve();
    await settleCatalog(sidebar);
  }
  expect(request).toHaveBeenCalledTimes(37);
  expect(sidebar.textContent).toContain("Replacement");
  expect(sidebar.textContent).not.toContain("Stale");
});
