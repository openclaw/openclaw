/* @vitest-environment jsdom */
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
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
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";
import "./app-sidebar.tsx";

// mock-isolation: Loading real paging code would hide a missing chunk on the first sidebar render.
vi.mock("./app-sidebar-session-catalog-pages.ts", () => {
  throw new TypeError("Failed to fetch dynamically imported module");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
});

it("keeps peer navigation and fresh-list retry usable without the paging chunk", async () => {
  const listing = createDeferred<ReturnType<typeof catalogPage>>();
  const peer = catalogPage([{ threadId: "peer", name: "Healthy peer" }]).catalogs[0]!;
  const beam = (name: string, cursor?: string) => ({
    ...catalogPage([{ threadId: "beam-thread", name }], cursor, "beam").catalogs[0]!,
    requiresFreshList: true as const,
  });
  const request = createGatewayRequestMock()
    .mockReturnValueOnce(listing.promise)
    .mockResolvedValueOnce({ catalogs: [beam("Recovered"), peer] });
  const { sidebar } = await mountCatalog(createTestGatewayClient(request));
  sidebar.sessionData.sessionCatalogPageDepths.set(
    sessionCatalogHostKey("beam", "gateway:local"),
    1,
  );
  listing.resolve({ catalogs: [beam("Partial page", "next"), peer] });
  await settleCatalog(sidebar);

  const link = () =>
    sidebar.querySelector<HTMLAnchorElement>('[data-session-key$=":peer"] a[href]');
  expect(link()?.textContent).toContain("Healthy peer");
  expect(link()?.href).toContain("peer");
  expect(sidebar.textContent).not.toContain("Partial page");
  const error = () => sidebar.querySelector('[data-session-catalog-error="beam"]');
  expect(error()).not.toBeNull();
  const retry = sidebar.querySelector<HTMLButtonElement>('[data-session-catalog-load-more="beam"]');
  expect(retry?.textContent).toContain("Retry");
  expect(retry?.disabled).toBe(false);
  retry!.click();
  await settleCatalog(sidebar);
  expect(request).toHaveBeenCalledTimes(2);
  expect(error()).toBeNull();
  expect(sidebar.textContent).toContain("Recovered");
  expect(link()?.textContent).toContain("Healthy peer");
});

function page(ids: string[], cursor?: string) {
  return catalogPage(
    ids.map((threadId) => ({ threadId, name: threadId })),
    cursor,
  );
}

it("appends each visible Load More page once without the replay chunk", async () => {
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(page(["original"], "second"))
    .mockResolvedValueOnce(page(["original", "appended"], "last"))
    .mockResolvedValueOnce(page(["terminal"]));
  const { sidebar } = await mountCatalog(createTestGatewayClient(request));
  await settleCatalog(sidebar);
  const more = () =>
    sidebar.querySelector<HTMLButtonElement>('[data-session-catalog-load-more="codex"]');
  const rows = () =>
    sidebar.sessionData.sessionCatalogs[0]?.hosts[0]?.sessions.map((row) => row.threadId);
  expect(more()?.disabled).toBe(false);
  more()!.click();
  await settleCatalog(sidebar);
  expect(rows()).toEqual(["original", "appended"]);
  expect(sidebar.textContent).toContain("appended");
  more()!.click();
  await settleCatalog(sidebar);
  expect(rows()).toEqual(["original", "appended", "terminal"]);
  expect(sidebar.textContent).toContain("terminal");
  expect(more()).toBeNull();
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenNthCalledWith(
    2,
    "sessions.catalog.list",
    expect.objectContaining({ cursors: { "gateway:local": "second" } }),
  );
  expect(request).toHaveBeenNthCalledWith(
    3,
    "sessions.catalog.list",
    expect.objectContaining({ cursors: { "gateway:local": "last" } }),
  );
});

it("discovers the first visible row past empty pages without the replay chunk", async () => {
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(page([], "second"))
    .mockResolvedValueOnce(page([], "last"))
    .mockResolvedValueOnce(page(["discovered"]));
  const { sidebar } = await mountCatalog(createTestGatewayClient(request));
  await settleCatalog(sidebar);
  expect(sidebar.textContent).toContain("discovered");
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenNthCalledWith(
    3,
    "sessions.catalog.list",
    expect.objectContaining({ cursors: { "gateway:local": "last" } }),
  );
});

it("discards a pending page when the viewer changes without the replay chunk", async () => {
  const pending = createDeferred<ReturnType<typeof page>>();
  const request = createGatewayRequestMock()
    .mockResolvedValueOnce(page(["original"], "second"))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(page(["replacement"]));
  const { sidebar, gateway } = await mountCatalog(createTestGatewayClient(request), {
    snapshot: { selfUser: { id: "first", name: "First" } },
  });
  await settleCatalog(sidebar);
  sidebar.querySelector<HTMLButtonElement>('[data-session-catalog-load-more="codex"]')!.click();
  expect(request).toHaveBeenCalledTimes(2);
  gateway.publish({ selfUser: { id: "second", name: "Second" } });
  await settleCatalog(sidebar);
  expect(sidebar.textContent).not.toContain("original");
  pending.resolve(page(["stale"]));
  await settleCatalog(sidebar);
  expect(sidebar.textContent).toContain("replacement");
  expect(sidebar.textContent).not.toContain("stale");
  expect(request).toHaveBeenCalledTimes(3);
});
