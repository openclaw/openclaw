/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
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

function fresh(id: string, name: string, cursor: string) {
  return {
    ...catalogPage([{ threadId: name, name }], cursor, id).catalogs[0]!,
    requiresFreshList: true as const,
  };
}

it.each([false, true])(
  "retains progressive Load More once per target through aggregate admission (busy: %s)",
  async (busy) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const release = createDeferred();
    outage.wait = release.promise;
    const ids = ["beam", "other"];
    const before = { catalogs: ids.map((id) => fresh(id, "Expired " + id, "stale-" + id)) };
    const aggregate = createDeferred<typeof before>();
    const request = createGatewayRequestMock()
      .mockReturnValueOnce(aggregate.promise)
      .mockResolvedValueOnce({
        catalogs: ids.map((id) => fresh(id, "Authorized " + id, "new-" + id)),
      });
    for (const id of ids) {
      request.mockResolvedValueOnce(
        catalogPage([{ threadId: id, name: "Appended " + id }], "further-" + id, id),
      );
    }
    const { sidebar, gateway } = await mountCatalog(createTestGatewayClient(request));
    try {
      await settleCatalog(sidebar);
      const progressId = (request.mock.calls[0]![1] as { progressId: string }).progressId;
      for (const catalog of before.catalogs) {
        gateway.publishEvent("sessions.catalog.host", { agentId: "main", progressId, catalog });
      }
      await settleCatalog(sidebar);
      for (const id of ids) {
        const button = sidebar.querySelector<HTMLButtonElement>(
          `[data-session-catalog-load-more="${id}"]`,
        );
        expect(button?.disabled).toBe(false);
        button!.click();
        button!.click();
      }
      expect(request).toHaveBeenCalledTimes(1);
      if (busy) {
        aggregate.reject(
          new GatewayRequestError({
            code: "UNAVAILABLE",
            message: "server busy",
            retryable: true,
            retryAfterMs: 2000,
          }),
        );
        await vi.advanceTimersByTimeAsync(1999);
        expect(request).toHaveBeenCalledTimes(1);
      } else {
        aggregate.resolve(before);
      }
      await vi.advanceTimersByTimeAsync(3000);
      await sidebar.updateComplete;
      expect(
        request.mock.calls
          .slice(2)
          .map(([, params]) => (params as { cursors: Record<string, string> }).cursors),
      ).toEqual(ids.map((id) => ({ "gateway:local": "new-" + id })));
      expect(sidebar.textContent).not.toContain("Expired");
      for (const id of ids) {
        expect(sidebar.textContent).toContain("Appended " + id);
      }
      expect(sidebar.sessionData.sessionCatalogLive.pendingReplays.size).toBe(0);
    } finally {
      release.resolve();
      await settleCatalog(sidebar);
    }
  },
);
