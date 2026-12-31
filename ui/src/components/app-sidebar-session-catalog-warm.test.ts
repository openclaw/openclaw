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

function beam(name: string, cursor?: string) {
  return catalogPage([{ threadId: name, name }], cursor, "beam");
}

it.each(["manual", "replay"])(
  "preserves the clicked window when warm %s finishes first",
  async (first) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const replay = createDeferred<ReturnType<typeof beam>>();
    const manual = createDeferred<ReturnType<typeof beam>>();
    const request = createGatewayRequestMock()
      .mockResolvedValueOnce(beam("Original", "more"))
      .mockResolvedValueOnce(beam("Expanded", "old"))
      .mockResolvedValueOnce(beam("Replacement", "new"))
      .mockReturnValueOnce(replay.promise)
      .mockReturnValueOnce(manual.promise);
    const { sidebar } = await mountCatalog(createTestGatewayClient(request));
    const owner = sidebar.sessionData;
    await settleCatalog(sidebar);
    await owner.loadMoreSessionCatalog("beam");
    await settleCatalog(sidebar);
    const refresh = owner.refreshSessionCatalogs();
    await settleCatalog(sidebar);
    expect(request.mock.calls[3]?.[1]).toMatchObject({ cursors: { "gateway:local": "new" } });
    const button = sidebar.querySelector<HTMLButtonElement>(
      '[data-session-catalog-load-more="beam"]',
    );
    expect(button?.disabled).toBe(false);
    button!.click();
    await settleCatalog(sidebar);
    expect(request.mock.calls[4]?.[1]).toMatchObject({ cursors: { "gateway:local": "old" } });
    const background = () => replay.resolve(beam("Replayed", "changed"));
    const foreground = () => manual.resolve(beam("Clicked"));
    if (first === "manual") {
      foreground();
    } else {
      background();
    }
    await settleCatalog(sidebar);
    if (first === "manual") {
      background();
    } else {
      foreground();
    }
    await refresh;
    await settleCatalog(sidebar);
    expect(sidebar.textContent).toContain("Clicked");
    expect(sidebar.textContent).toContain("Original");
    expect(sidebar.textContent).not.toContain("Replacement");
    expect(owner.loadingMoreSessionCatalogIds.size).toBe(0);
    expect(owner.sessionCatalogs[0]?.hosts[0]?.pending).not.toBe(true);
    expect(request).toHaveBeenCalledTimes(5);
  },
);
