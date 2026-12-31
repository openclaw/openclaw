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

it("gives the displayed continuation priority when replay settles before its response", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const release = createDeferred();
  outage.wait = release.promise;
  const manual = createDeferred<ReturnType<typeof beam>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(beam("Original", "more"))
    .mockResolvedValueOnce(beam("Expanded", "old"))
    .mockResolvedValueOnce(beam("Replacement root", "replay"))
    .mockReturnValueOnce(manual.promise)
    .mockResolvedValueOnce(beam("Replayed", "current"));
  const { sidebar } = await mountCatalog(createTestGatewayClient(request));
  const owner = sidebar.sessionData;
  try {
    await settleCatalog(sidebar);
    await owner.loadMoreSessionCatalog("beam");
    await outage.entered.promise;
    await owner.refreshSessionCatalogs();
    await sidebar.updateComplete;
    const button = sidebar.querySelector<HTMLButtonElement>(
      '[data-session-catalog-load-more="beam"]',
    );
    expect(button?.disabled).toBe(false);
    button!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(request.mock.calls[3]?.[1]).toMatchObject({ cursors: { "gateway:local": "old" } });
    release.resolve();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    manual.resolve(beam("Manual page"));
    await settleCatalog(sidebar);
    expect(sidebar.textContent).toContain("Manual page");
    expect(sidebar.textContent).toContain("Original");
    expect(sidebar.textContent).not.toContain("Replayed");
    expect(owner.sessionCatalogs[0]?.hosts[0]?.pending).not.toBe(true);
    expect(owner.sessionCatalogLive.pendingReplays.size).toBe(0);
    expect(owner.loadingMoreSessionCatalogIds.size).toBe(0);
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    release.resolve();
    manual.resolve(beam("Manual page"));
    await settleCatalog(sidebar);
  }
});
