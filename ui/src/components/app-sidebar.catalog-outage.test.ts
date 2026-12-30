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
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";
import "./app-sidebar.tsx";

// mock-isolation: Loading real paging code would hide a missing chunk on the first sidebar render.
vi.mock("./app-sidebar-session-catalog-pages.ts", () => {
  throw new TypeError("Failed to fetch dynamically imported module");
});

it("keeps peer navigation and fresh-list retry usable without the paging chunk", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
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
