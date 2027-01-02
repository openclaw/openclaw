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

function fresh(name: string, cursor?: string) {
  const result = beam(name, cursor);
  return {
    catalogs: [{ ...result.catalogs[0]!, requiresFreshList: true as const }],
  };
}

it("continues only from a newly authorized list on Load More and Retry without waiting for replay", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const release = createDeferred();
  outage.wait = release.promise;
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(fresh("Revoked", "obsolete"))
    .mockResolvedValueOnce(fresh("First head", "first"))
    .mockRejectedValueOnce(new Error("Source unavailable"))
    .mockResolvedValueOnce(fresh("Authorized", "second"))
    .mockResolvedValueOnce(fresh("Continuation"));
  const { sidebar } = await mountCatalog(createTestGatewayClient(request));
  const button = () =>
    sidebar.querySelector<HTMLButtonElement>('[data-session-catalog-load-more="beam"]');
  try {
    await settleCatalog(sidebar);
    button()!.click();
    await vi.advanceTimersByTimeAsync(0);
    await sidebar.updateComplete;
    expect(sidebar.textContent).not.toContain("Revoked");
    expect(request.mock.calls[2]?.[1]).toMatchObject({ cursors: { "gateway:local": "first" } });
    expect(sidebar.textContent).not.toContain("First head");
    expect(button()?.textContent).toContain("Retry");
    button()!.click();
    await vi.advanceTimersByTimeAsync(0);
    await sidebar.updateComplete;
    expect(request.mock.calls[4]?.[1]).toMatchObject({ cursors: { "gateway:local": "second" } });
    expect(request).toHaveBeenCalledTimes(5);
    expect(sidebar.textContent).toContain("Authorized");
    expect(sidebar.textContent).toContain("Continuation");
    expect(button()).toBeNull();
  } finally {
    release.resolve();
    await settleCatalog(sidebar);
  }
});
