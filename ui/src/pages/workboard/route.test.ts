// @vitest-environment jsdom

import type { RouteLocation, RouterHistory } from "@openclaw/uirouter";
import { render } from "@solidjs/web";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createApplicationRouter, startApplicationRouter } from "../../app-routes.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import type { PluginPageProps } from "../plugin/plugin-page-lifecycle.ts";
import { resolveWorkboardRouteLocation, type WorkboardRouteData } from "./route-location.ts";
import { page } from "./route.tsx";

vi.mock("../plugin/plugin-page.tsx", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugin/plugin-page.tsx")>()),
  PluginPage: (props: PluginPageProps) =>
    JSON.stringify({ pluginId: props.pluginId, tabId: props.tabId, params: props.params }),
}));

function at(pathname: string, search = "", hash = ""): RouteLocation {
  return { pathname, search, hash };
}

function routeFixture(initialLocation = at("/ui/settings/about")) {
  let location = initialLocation;
  let historyListener: ((location: RouteLocation) => void) | undefined;
  const history: RouterHistory = {
    location: () => location,
    push: (next) => {
      location = next;
    },
    replace: (next) => {
      location = next;
    },
    listen: (listener) => {
      historyListener = listener;
      return () => {
        historyListener = undefined;
      };
    },
  };
  const router = createApplicationRouter();
  onTestFinished(() => router.stop());
  const loading = createDeferred();
  const component = createDeferred<{ renderSolid: () => null }>();
  router.getRoute("about")!.component = async () => ({ renderSolid: () => null });
  router.getRoute("workboard")!.component = () => {
    loading.resolve();
    return component.promise;
  };
  const context = {
    basePath: "/ui",
    gateway: createApplicationGateway().gateway,
  } as unknown as ApplicationContext;
  return {
    router,
    history,
    context,
    loading,
    started: startApplicationRouter(router, history, context.basePath, context),
    navigate(next: RouteLocation) {
      return router.navigate("workboard", context, { history: "push" }, next);
    },
    expectLocation(next: RouteLocation) {
      expect(history.location()).toEqual(next);
      expect(router.getState().location).toEqual(next);
    },
    resolve: () => component.resolve({ renderSolid: () => null }),
    pop(next: RouteLocation) {
      location = next;
      historyListener?.(next);
    },
  };
}

const legacyBoardLocation = at("/ui/workboard", "?board=ops&agent=writer", "#original");
const canonicalBoardLocation = at("/ui/workboard/ops", "?agent=writer", "#original");

it("keeps a newer query and hash on the same board when old route loading finishes", async () => {
  const location = at("/ui/workboard/ops", "?agent=reviewer", "#latest");
  const fixture = routeFixture();
  await fixture.started;
  const oldNavigation = fixture.navigate(legacyBoardLocation);
  await fixture.loading.promise;
  const newNavigation = fixture.navigate(location);
  fixture.resolve();
  await Promise.all([oldNavigation, newNavigation]);
  fixture.expectLocation(location);
  expect(fixture.router.getState().matches[0]?.routeId).toBe("workboard");
});

it("preloads without navigation and canonicalizes the later visit to the cached board", async () => {
  const fixture = routeFixture();
  await fixture.started;
  const activeLocation = fixture.history.location();
  const preload = fixture.router.preloadLocation(legacyBoardLocation, fixture.context);
  await fixture.loading.promise;
  fixture.resolve();
  await preload;
  fixture.expectLocation(activeLocation);
  expect(fixture.router.getState().matches[0]?.routeId).toBe("about");
  await fixture.navigate(legacyBoardLocation);
  fixture.expectLocation(canonicalBoardLocation);
  expect(fixture.router.getState().matches[0]?.data).toMatchObject({ boardFilter: "ops" });
});

it.each(["startup", "history"] as const)(
  "canonicalizes a %s alias before asynchronous route loading",
  async (entry) => {
    const fixture = routeFixture(entry === "startup" ? legacyBoardLocation : undefined);
    if (entry === "history") {
      await fixture.started;
      fixture.pop(legacyBoardLocation);
    }
    await fixture.loading.promise;
    expect.soft(fixture.history.location()).toEqual(canonicalBoardLocation);
    fixture.resolve();
    await fixture.started;
    await vi.waitFor(() => {
      expect(fixture.router.getState()).toMatchObject({
        status: "success",
        location: canonicalBoardLocation,
      });
    });
    expect(fixture.router.getState().matches[0]?.data).toMatchObject({ boardFilter: "ops" });
  },
);

it("normalizes an invalid legacy board to the all-boards route", () => {
  expect(
    resolveWorkboardRouteLocation(at("/ui/workboard", "?board=not%20valid&agent=main"), "/ui"),
  ).toEqual({
    boardFilter: "__all__",
    search: "?agent=main",
    canonicalLocation: at("/ui/workboard", "?agent=main"),
  });
});

it("passes an exact native Workboard card and tenant to the mounted plugin page", async () => {
  const fixture = routeFixture();
  await fixture.started;
  const location = at("/ui/workboard/ops", "?p.cardId=fictional-card&p.tenant=fictional");
  const pending = fixture.navigate(location);
  await fixture.loading.promise;
  fixture.resolve();
  await pending;
  fixture.expectLocation(location);

  const { renderSolid } = await page.component();
  const container = document.createElement("div");
  const data = fixture.router.getState().matches[0]?.data as WorkboardRouteData | undefined;
  const dispose = render(
    () => renderSolid({ data, loaderPending: false, presented: true }),
    container,
  );
  onTestFinished(dispose);
  expect(JSON.parse(container.textContent ?? "")).toEqual({
    pluginId: "workboard",
    tabId: "workboard",
    params: { boardId: "ops", cardId: "fictional-card", tenant: "fictional" },
  });
});
