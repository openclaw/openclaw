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
import { scheduleSessionCatalogRefresh } from "./session-data-catalog.ts";

it.each([
  { cursors: ["A", "B"], repeat: "A" },
  { cursors: ["A", "B", "C"], repeat: "A" },
  { cursors: ["A", "B", "C"], repeat: "B" },
  { cursors: ["A", "B", "C"], repeat: undefined },
])(
  "tracks foreground cursors through discovery: $cursors, repeat $repeat",
  async ({ cursors, repeat }) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const row = (name: string, cursor?: string) =>
      catalogPage([{ threadId: name, name }], cursor, "beam");
    const manual = createDeferred<ReturnType<typeof row>>();
    const request = createGatewayRequestMock()
      .mockResolvedValueOnce(row("Original", "old"))
      .mockReturnValueOnce(manual.promise);
    for (const cursor of cursors) {
      request.mockResolvedValueOnce(catalogPage([], cursor, "beam"));
    }
    request
      .mockResolvedValueOnce(repeat ? catalogPage([], repeat, "beam") : row("Discovered"))
      .mockResolvedValue(row("Duplicate read"));
    const { sidebar } = await mountCatalog(createTestGatewayClient(request));
    const owner = sidebar.sessionData;
    await settleCatalog(sidebar);
    const click = owner.loadMoreSessionCatalog("beam");
    await settleCatalog(sidebar);
    const before = owner.sessionCatalogRevision;
    await owner.refreshSessionCatalogs();
    await settleCatalog(sidebar);
    const revision = owner.sessionCatalogRevision;
    const published = owner.sessionCatalogs[0]?.hosts[0];
    manual.resolve(row("Obsolete"));
    await click;
    await settleCatalog(sidebar);
    expect(
      request.mock.calls.map(([, params]) =>
        params &&
        typeof params === "object" &&
        "cursors" in params &&
        params.cursors &&
        typeof params.cursors === "object"
          ? Object.values(params.cursors)[0]
          : "root",
      ),
    ).toEqual(["root", "old", "root", ...cursors]);
    expect(published?.error?.code).toBe(repeat ? "PAGINATION_FAILED" : undefined);
    expect(published?.nextCursor).toBeUndefined();
    expect([...owner.sessionCatalogPageDepths.values()]).toEqual([
      cursors.length - (repeat ? 1 : 0),
    ]);
    expect(revision - before).toBeGreaterThanOrEqual(cursors.length - 1);
    expect(revision - before).toBeLessThanOrEqual(cursors.length + 1);
    expect(owner.sessionCatalogRevision).toBe(revision);
    expect(owner.sessionCatalogs[0]?.hosts[0]).toBe(published);
    expect(owner.loadingMoreSessionCatalogIds.size).toBe(0);
    expect(sidebar.textContent).not.toContain("Original");
    expect(sidebar.textContent).not.toContain("Obsolete");
    if (repeat) {
      expect(published?.sessions).toEqual([]);
    } else {
      expect(sidebar.textContent).toContain("Discovered");
    }
  },
);

it.each(["outstanding", "applied", "settled"])(
  "replays one manual page when bootstrap admits refresh with the page %s",
  async (phase) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const row = (name: string, cursor?: string) =>
      catalogPage([{ threadId: name, name }], cursor, "beam");
    const manual = createDeferred<ReturnType<typeof row>>();
    const request = createGatewayRequestMock()
      .mockResolvedValueOnce(row("Original", "old"))
      .mockReturnValueOnce(manual.promise)
      .mockResolvedValueOnce(row("Replacement", "fresh"))
      .mockResolvedValueOnce(row("Replayed", "next"))
      .mockResolvedValueOnce(row("Unrequested"));
    const { sidebar } = await mountCatalog(createTestGatewayClient(request));
    const owner = sidebar.sessionData;
    await settleCatalog(sidebar);
    const click = owner.loadMoreSessionCatalog("beam");
    await settleCatalog(sidebar);
    expect(request.mock.calls[1]?.[1]).toMatchObject({ cursors: { "gateway:local": "old" } });
    const slot = createDeferred();
    const boundary = slot.promise.then(() => ({
      loading: owner.loadingMoreSessionCatalogIds.has("beam"),
      depths: [...owner.sessionCatalogPageDepths.values()],
      calls: request.mock.calls.length,
    }));
    const bootstrap = owner.context.connectionBootstrap;
    const first = bootstrap.run({}, () => slot.promise);
    const second = bootstrap.run({}, () => slot.promise);
    scheduleSessionCatalogRefresh(owner);
    await settleCatalog(sidebar, 5_000);
    if (phase !== "outstanding") {
      manual.resolve(row("Manual"));
      await manual.promise;
      if (phase === "settled") {
        await click;
      }
    }
    slot.resolve();
    expect(await boundary).toEqual({
      loading: phase !== "settled",
      depths: phase === "outstanding" ? [] : [1],
      calls: 2,
    });
    await Promise.all([first, second]);
    await settleCatalog(sidebar);
    const published = owner.sessionCatalogs[0]?.hosts[0];
    manual.resolve(row("Manual"));
    await click;
    await settleCatalog(sidebar);
    expect(owner.sessionCatalogs[0]?.hosts[0]).toBe(published);
    expect(request.mock.calls[3]?.[1]).toMatchObject({ cursors: { "gateway:local": "fresh" } });
    expect({
      depths: [...owner.sessionCatalogPageDepths.values()],
      calls: request.mock.calls.length,
    }).toEqual({ depths: [1], calls: 4 });
    expect(published?.nextCursor).toBe("next");
    expect(sidebar.textContent).toContain("Replayed");
    expect(sidebar.textContent).not.toContain("Manual");
    expect(sidebar.textContent).not.toContain("Unrequested");
    expect(owner.loadingMoreSessionCatalogIds.size).toBe(0);
  },
);
