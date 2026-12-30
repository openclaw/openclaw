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

it("resumes discovery beyond replay depth while another catalog is still loading", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const release = createDeferred<void>();
  outage.wait = release.promise;
  const peer = createDeferred<ReturnType<typeof catalogPage>>();
  const root = { catalogs: catalogPage([], "A", "beam").catalogs };
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(beam("Original", "more"))
    .mockResolvedValueOnce(beam("Expanded", "last"));
  const { sidebar } = await mountCatalog(createTestGatewayClient(request));
  const owner = sidebar.sessionData;
  const cursors = () =>
    request.mock.calls.flatMap(([, params]) =>
      params &&
      typeof params === "object" &&
      "cursors" in params &&
      params.cursors &&
      typeof params.cursors === "object"
        ? Object.values(params.cursors)
        : [],
    );
  try {
    await settleCatalog(sidebar);
    await owner.loadMoreSessionCatalog("beam");
    await outage.entered.promise;
    for (let i = 0; i < 32; i++) {
      request.mockResolvedValueOnce(root);
      await owner.refreshSessionCatalogs();
    }
    expect(cursors()).toEqual(["more"]);
    request
      .mockResolvedValueOnce({ catalogs: [...root.catalogs, ...catalogPage([], "peer").catalogs] })
      .mockReturnValueOnce(peer.promise)
      .mockResolvedValueOnce(catalogPage([], "B", "beam"))
      .mockResolvedValueOnce(beam("First visible"));
    const refreshing = owner.refreshSessionCatalogs();
    await vi.advanceTimersByTimeAsync(0);
    expect(cursors()).toEqual(["more", "peer"]);
    release.resolve();
    await settleCatalog(sidebar);
    await vi.advanceTimersByTimeAsync(0);
    await sidebar.updateComplete;
    expect(cursors()).toEqual(["more", "peer", "A", "B"]);
    expect(sidebar.textContent).toContain("First visible");
    peer.resolve(catalogPage([{ threadId: "other", name: "Other host" }]));
    await refreshing;
    await settleCatalog(sidebar);
    expect(sidebar.textContent).toContain("Other host");
    expect(sidebar.textContent).not.toContain("Expanded");
    expect(cursors()).toEqual(["more", "peer", "A", "B"]);
  } finally {
    release.resolve();
    peer.resolve(catalogPage([]));
    await settleCatalog(sidebar);
  }
});
